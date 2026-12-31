// End-to-end local loopback tests for separately opt-in streaming GitHub HTTPS push.
// Verifies separate push opt-in, trusted-boundary single-ref + expected-update enforcement (raw & gzip),
// post-lock and mid-exchange attempt/approval rechecks, decoupled TTL expiry, >128 MiB streaming uploads,
// and cancellation when a client closes before upstream sends response headers.
import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {Readable} from 'node:stream';
import zlib from 'node:zlib';
import {execFile, execFileSync, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'herald-gitremote-https-push-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 agent: {name: 'Herald'},
 mode: 'personal',
 owner: {name: 'Owner'},
 gitlab: {host: ''},
 github: {account: 'alice', orgs: [], orgSpaces: {}, https: false, httpsPush: false},
 network: {intranetHosts: []},
 extensions: [],
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
mkdirSync(join(process.env.HERALD_DATA, 'secrets'), {recursive: true, mode: 0o700});
mkdirSync(join(process.env.HERALD_DATA, 'spaces', 'private', 'workspace'), {recursive: true});

const {db, now, setSetting} = await import('../core/store.ts');
const {
 isGitHttpsPushEnabled,
 parseReceivePackHeader,
 startGitHttpsProxy,
 buildHttpsGitConfig,
 sanitizeHttpsGitOutput,
} = await import('../core/tools/gitremote-https.ts');
const {
 gitRemoteTool,
 checkoutLockKey,
 resolveConfinedGitDir,
 buildHelperScript,
 setGitHttpsProxyForTests,
 setGitHelperRunnerForTests,
 setGitHttpsTicketTtlForTests,
} = await import('../core/tools/gitremote.ts');

const FAKE_HOST_TOKEN = 'ghp_host_push_secret_9876543210';
const EXPECTED_UPSTREAM_AUTH = 'Basic ' + Buffer.from(`x-access-token:${FAKE_HOST_TOKEN}`).toString('base64');
const ZERO_OID = '0'.repeat(40);
const OID_A = 'a'.repeat(40);
const OID_B = 'b'.repeat(40);
const OID_C = 'c'.repeat(40);

const reposRoot = join(root, 'repos');
mkdirSync(join(reposRoot, 'alice'), {recursive: true});

function pktLine(str) {
 const buf = Buffer.from(str, 'utf8');
 const len = (buf.length + 4).toString(16).padStart(4, '0');
 return Buffer.concat([Buffer.from(len, 'ascii'), buf]);
}

function buildReceivePackBody(commands, packTail = Buffer.from('PACK\x00\x00\x00\x02\x00\x00\x00\x00')) {
 const parts = commands.map((c, idx) =>
  pktLine(idx === 0 ? `${c.oldOid} ${c.newOid} ${c.ref}\0report-status\n` : `${c.oldOid} ${c.newOid} ${c.ref}\n`),
 );
 parts.push(Buffer.from('0000', 'ascii'));
 if (packTail.length) parts.push(packTail);
 return Buffer.concat(parts);
}

function createBareRepo(rel) {
 const bare = join(reposRoot, rel);
 const seed = mkdtempSync(join(root, 'seed-'));
 execFileSync('git', ['init', '--bare', '-b', 'main', bare], {stdio: 'pipe'});
 execFileSync('git', ['-C', bare, 'config', 'http.receivepack', 'true'], {stdio: 'pipe'});
 execFileSync('git', ['init', '-b', 'main', seed], {stdio: 'pipe'});
 execFileSync('git', ['-C', seed, 'config', 'user.email', 'test@example.com'], {stdio: 'pipe'});
 execFileSync('git', ['-C', seed, 'config', 'user.name', 'Test'], {stdio: 'pipe'});
 writeFileSync(join(seed, 'README.md'), `seed ${rel}\n`);
 execFileSync('git', ['-C', seed, 'add', '.'], {stdio: 'pipe'});
 execFileSync('git', ['-C', seed, 'commit', '-m', 'init'], {stdio: 'pipe'});
 execFileSync('git', ['-C', seed, 'push', bare, 'main'], {stdio: 'pipe'});
 rmSync(seed, {recursive: true, force: true});
 return bare;
}

const privateBare = createBareRepo('alice/private-repo.git');
createBareRepo('alice/other-repo.git');

let upstreamServer;
let upstreamOrigin = '';
let proxy;
let proxyOrigin = '';
const upstreamLog = [];

let pausedUploadReceived = null;
let pausedUploadAborted = null;
let pausedUploadSawAbort = false;

function runGitHttpBackend(req, res) {
 const url = new URL(req.url, 'http://127.0.0.1');
 const env = {
  ...process.env,
  GIT_PROJECT_ROOT: reposRoot,
  GIT_HTTP_EXPORT_ALL: '1',
  PATH_INFO: url.pathname,
  QUERY_STRING: url.search.replace(/^\?/, ''),
  REQUEST_METHOD: req.method,
  CONTENT_TYPE: req.headers['content-type'] || '',
  REMOTE_USER: 'alice',
  ...(req.headers['content-length'] ? {CONTENT_LENGTH: String(req.headers['content-length'])} : {}),
  ...(req.headers['git-protocol'] ? {HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'])} : {}),
 };
 const child = spawn('git', ['http-backend'], {env});
 req.pipe(child.stdin);

 let headerDone = false;
 let headerBuf = Buffer.alloc(0);
 child.stdout.on('data', chunk => {
  if (headerDone) {
   res.write(chunk);
   return;
  }
  headerBuf = Buffer.concat([headerBuf, chunk]);
  let sep = headerBuf.indexOf('\r\n\r\n');
  let sepLen = 4;
  if (sep < 0) {
   sep = headerBuf.indexOf('\n\n');
   sepLen = 2;
  }
  if (sep < 0) return;
  headerDone = true;
  const rawHeaders = headerBuf.subarray(0, sep).toString('utf8').split(/\r?\n/);
  const bodyRemainder = headerBuf.subarray(sep + sepLen);
  let status = 200;
  const headers = {};
  for (const line of rawHeaders) {
   const idx = line.indexOf(':');
   if (idx < 0) continue;
   const k = line.slice(0, idx).trim().toLowerCase();
   const v = line.slice(idx + 1).trim();
   if (k === 'status') status = parseInt(v, 10) || 200;
   else headers[k] = v;
  }
  res.writeHead(status, headers);
  if (bodyRemainder.length) res.write(bodyRemainder);
 });
 child.stdout.on('end', () => {
  if (!res.writableEnded) res.end();
 });
 child.on('error', () => {
  if (!res.headersSent) res.writeHead(500);
  if (!res.writableEnded) res.end();
 });
}

before(async () => {
 upstreamServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const auth = req.headers.authorization || null;
  upstreamLog.push({method: req.method, path: url.pathname + url.search, auth});

  // Synthetic streaming upload endpoint (> 128 MiB pack upload & gzip boundary check)
  if (url.pathname === '/alice/stream-push.git/git-receive-pack' && req.method === 'POST') {
   if (auth !== EXPECTED_UPSTREAM_AUTH) {
    res.writeHead(401, {'www-authenticate': 'Basic realm="git"'});
    res.end('auth required');
    return;
   }
   let total = 0;
   req.on('data', chunk => { total += chunk.length; });
   req.on('end', () => {
    res.writeHead(200, {'content-type': 'application/x-git-receive-pack-result'});
    res.end(`received:${total}`);
   });
   return;
  }

  // Upstream that holds BEFORE sending response headers until client disconnects or job revokes
  if (url.pathname === '/alice/paused-push.git/git-receive-pack' && req.method === 'POST') {
   if (auth !== EXPECTED_UPSTREAM_AUTH) {
    res.writeHead(401);
    res.end('auth required');
    return;
   }
   const markAborted = () => {
    pausedUploadSawAbort = true;
    pausedUploadAborted?.resolve();
   };
   req.once('aborted', markAborted);
   req.once('close', () => {
    if (!res.writableEnded) markAborted();
   });
   res.once('close', () => {
    if (!res.writableEnded) markAborted();
   });
   req.on('data', () => {});
   pausedUploadReceived?.resolve();
   // Intentionally do NOT call res.writeHead(...) so upstream holds prior to response headers.
   return;
  }

  // Cross-repo redirect attack on git-receive-pack info/refs
  if (url.pathname === '/alice/redirect-write.git/info/refs') {
   res.writeHead(302, {location: `${upstreamOrigin}/alice/other-repo.git/info/refs?service=git-receive-pack`});
   res.end();
   return;
  }

  // Service-upgrade redirect attack (upload-pack -> receive-pack)
  if (url.pathname === '/alice/service-upgrade.git/info/refs') {
   res.writeHead(302, {location: `${upstreamOrigin}/alice/service-upgrade.git/info/refs?service=git-receive-pack`});
   res.end();
   return;
  }

  if (auth !== EXPECTED_UPSTREAM_AUTH) {
   res.writeHead(401, {'www-authenticate': 'Basic realm="git"'});
   res.end('auth required');
   return;
  }
  runGitHttpBackend(req, res);
 });

 await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve));
 upstreamOrigin = `http://127.0.0.1:${upstreamServer.address().port}`;
 proxy = await startGitHttpsProxy({host: '127.0.0.1', port: 0, upstreamBase: upstreamOrigin});
 proxyOrigin = `http://${proxy.host}:${proxy.port}`;
});

after(async () => {
 setGitHelperRunnerForTests(null);
 setGitHttpsTicketTtlForTests(null);
 setGitHttpsProxyForTests(null, null);
 if (proxy) await proxy.close();
 if (upstreamServer) await new Promise(resolve => upstreamServer.close(resolve));
 try { db.close(); } catch {}
 rmSync(root, {recursive: true, force: true});
});

function insertTask(id, {status = 'running', approved = now(), attempts = 1, origin = {isOwner: true}} = {}) {
 db.prepare(`INSERT OR REPLACE INTO tasks(id,space_id,title,prompt,status,mode,approved,attempts,origin,created,updated)
  VALUES(?,'private','push-test','p',?,'work',?,?,?,?,?)`).run(
  id, status, approved, attempts, JSON.stringify(origin), now(), now(),
 );
 return db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
}

function withHttpsPushEnv(fn) {
 const prevHttps = process.env.HERALD_GIT_HTTPS;
 const prevPush = process.env.HERALD_GIT_HTTPS_PUSH;
 process.env.HERALD_GIT_HTTPS = '1';
 process.env.HERALD_GIT_HTTPS_PUSH = '1';
 return Promise.resolve().then(fn).finally(() => {
  if (prevHttps === undefined) delete process.env.HERALD_GIT_HTTPS;
  else process.env.HERALD_GIT_HTTPS = prevHttps;
  if (prevPush === undefined) delete process.env.HERALD_GIT_HTTPS_PUSH;
  else process.env.HERALD_GIT_HTTPS_PUSH = prevPush;
 });
}

function runHelperFixture({action, repo, dest, cmd, jobToken, tmpDir}) {
 const forced = buildHttpsGitConfig(join(tmpDir, 'cred'));
 const script = buildHelperScript('https', tmpDir);
 const url = `${proxyOrigin}/${repo}.git`;
 const fullArgs = cmd.map(a => a === '__URL__' ? url : a);
 const env = {
  PATH: process.env.PATH,
  HOME: tmpDir,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '/bin/false',
  SSH_ASKPASS: '/bin/false',
  GIT_CONFIG_COUNT: String(forced.length),
  ACTION: action,
  URL: url,
  REPO: repo,
  DEST: dest,
  REF: '',
  PATHS: '',
 };
 forced.forEach(([k, v], idx) => {
  env[`GIT_CONFIG_KEY_${idx}`] = k;
  env[`GIT_CONFIG_VALUE_${idx}`] = v;
 });

 for (const arg of fullArgs) {
  assert.ok(!arg.includes(FAKE_HOST_TOKEN), 'host token must never appear in git argv');
  assert.ok(!arg.includes(jobToken), 'job token must never appear in git argv');
 }
 for (const [k, v] of Object.entries(env)) {
  assert.ok(!String(v).includes(FAKE_HOST_TOKEN), `host token leaked into env ${k}`);
  assert.ok(!String(v).includes(jobToken), `job token leaked into env ${k}`);
 }

 return new Promise(resolve => {
  const p = execFile('sh', ['-c', script, 'sh', '', ...fullArgs], {env, maxBuffer: 8 * 1024 * 1024}, (err, stdout, stderr) => {
   resolve({
    code: err ? (err.code ?? 1) : 0,
    out: sanitizeHttpsGitOutput(`${stdout}${stderr ? '\n' + stderr : ''}`, proxyOrigin, [jobToken, FAKE_HOST_TOKEN]),
   });
  });
  p.stdin.on('error', () => p.kill());
  p.stdin.end(jobToken);
 });
}

function makeLocalRepoWithCommit(dir, branch, filename, content) {
 mkdirSync(join(dir, '..'), {recursive: true});
 rmSync(dir, {recursive: true, force: true});
 execFileSync('git', ['clone', privateBare, dir], {stdio: 'pipe'});
 execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], {stdio: 'pipe'});
 execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], {stdio: 'pipe'});
 execFileSync('git', ['-C', dir, 'remote', 'set-url', 'origin', 'https://github.com/alice/private-repo.git'], {stdio: 'pipe'});
 if (branch !== 'main') execFileSync('git', ['-C', dir, 'checkout', '-b', branch], {stdio: 'pipe'});
 writeFileSync(join(dir, filename), content);
 execFileSync('git', ['-C', dir, 'add', filename], {stdio: 'pipe'});
 execFileSync('git', ['-C', dir, 'commit', '-m', `add ${filename}`], {stdio: 'pipe'});
 return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
}

test('HTTPS push is separately opt-in: enabling read-only HTTPS alone keeps push on SSH', async () => {
 assert.equal(isGitHttpsPushEnabled({}, {github: {}}), false);
 assert.equal(isGitHttpsPushEnabled({HERALD_GIT_HTTPS: '1'}, {github: {}}), false);
 assert.equal(isGitHttpsPushEnabled({HERALD_GIT_HTTPS_PUSH: '1'}, {github: {}}), false);
 assert.equal(isGitHttpsPushEnabled({HERALD_GIT_HTTPS: '0', HERALD_GIT_HTTPS_PUSH: '1'}, {github: {https: true, httpsPush: true}}), false);
 assert.equal(isGitHttpsPushEnabled({HERALD_GIT_HTTPS: '1', HERALD_GIT_HTTPS_PUSH: '0'}, {github: {https: true, httpsPush: true}}), false);
 assert.equal(isGitHttpsPushEnabled({HERALD_GIT_HTTPS: '1', HERALD_GIT_HTTPS_PUSH: '1'}, {github: {}}), true);
 assert.equal(isGitHttpsPushEnabled({}, {github: {https: true, httpsPush: true}}), true);

 const prevHttps = process.env.HERALD_GIT_HTTPS;
 const prevPush = process.env.HERALD_GIT_HTTPS_PUSH;
 process.env.HERALD_GIT_HTTPS = '1';
 delete process.env.HERALD_GIT_HTTPS_PUSH;
 setGitHttpsProxyForTests(proxy, null);
 writeFileSync(join(process.env.HERALD_DATA, 'secrets', 'github-token'), FAKE_HOST_TOKEN, {mode: 0o600});
 const task = insertTask('push-optin-1');
 try {
  await assert.rejects(
   () => gitRemoteTool({space_id: 'private', task_id: task.id, task}, {host: 'github', action: 'push', repo: 'alice/private-repo', ref: 'feat/x'}),
   err => err.statusCode === 409 && /SSH 密钥未配置/.test(err.message),
  );
 } finally {
  if (prevHttps === undefined) delete process.env.HERALD_GIT_HTTPS;
  else process.env.HERALD_GIT_HTTPS = prevHttps;
  if (prevPush === undefined) delete process.env.HERALD_GIT_HTTPS_PUSH;
  else process.env.HERALD_GIT_HTTPS_PUSH = prevPush;
  setGitHttpsProxyForTests(null, null);
 }
});

test('authorized HTTPS push updates feature branch and main (when permitted), enforces gates, and leaks zero credentials', async () => {
 await withHttpsPushEnv(async () => {
  setGitHttpsProxyForTests(proxy, null);
  const tokenPath = join(process.env.HERALD_DATA, 'secrets', 'github-token');
  writeFileSync(tokenPath, FAKE_HOST_TOKEN, {mode: 0o600});
  const work = mkdtempSync(join(root, 'push-work-'));

  const task = insertTask('push-feat-1');
  const containerDir = '/session/work/repo';
  const hostRepoDir = checkoutLockKey(task, containerDir);
  const expectedFeatSha = makeLocalRepoWithCommit(hostRepoDir, 'feat/https-push', 'feature.txt', 'hello streaming push\n');
  upstreamLog.length = 0;

  setGitHelperRunnerForTests(async input => {
   assert.equal(input.mode, 'https');
   assert.equal(input.action, 'push');
   assert.ok(!input.cmd.includes('--force') && !input.cmd.includes('-f'));
   const actualDir = checkoutLockKey(task, input.dir);
   return runHelperFixture({
    action: 'push',
    repo: input.repo,
    dest: actualDir,
    cmd: ['-C', actualDir, 'push', '--', '__URL__', `HEAD:refs/heads/${input.ref}`],
    jobToken: input.stdinPayload,
    tmpDir: join(work, `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
   });
  });

  try {
   // 1. Authorized feature-branch push succeeds end-to-end
   const res = await gitRemoteTool(
    {space_id: 'private', task_id: task.id, task},
    {host: 'github', action: 'push', repo: 'alice/private-repo', dir: containerDir, ref: 'feat/https-push'},
   );
   assert.equal(res.exitCode, 0, res.output);
   assert.ok(!res.output.includes(FAKE_HOST_TOKEN));
   assert.ok(!res.output.includes(proxyOrigin));
   assert.equal(proxy.activeJobCount(), 0);
   assert.equal(
    execFileSync('git', ['-C', privateBare, 'rev-parse', 'refs/heads/feat/https-push'], {encoding: 'utf8'}).trim(),
    expectedFeatSha,
   );
   const gitConfig = readFileSync(join(hostRepoDir, '.git', 'config'), 'utf8');
   assert.ok(gitConfig.includes('https://github.com/alice/private-repo.git'));
   assert.ok(!gitConfig.includes(proxyOrigin));
   assert.ok(!gitConfig.includes(FAKE_HOST_TOKEN));
   const writeHits = upstreamLog.filter(x => x.path.includes('receive-pack'));
   assert.ok(writeHits.length >= 2);
   assert.ok(writeHits.every(x => x.auth === EXPECTED_UPSTREAM_AUTH));

   // 2. Unapproved non-owner task is rejected (403)
   const unapproved = insertTask('push-unapproved', {approved: null, origin: {isOwner: false}});
   await assert.rejects(
    () => gitRemoteTool({space_id: 'private', task_id: unapproved.id, task: unapproved}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: containerDir, ref: 'feat/no'}),
    err => err.statusCode === 403,
   );

   // 3. Protected branch rejected when ownerDirectGithub=false, allowed + audited when true
   const mainDir = '/session/work/repo-main';
   const hostMainDir = checkoutLockKey(task, mainDir);
   const expectedMainSha = makeLocalRepoWithCommit(hostMainDir, 'main', 'main-direct.txt', 'owner direct push\n');
   setSetting('ownerDirectGithub', false);
   upstreamLog.length = 0;
   await assert.rejects(
    () => gitRemoteTool({space_id: 'private', task_id: task.id, task}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: mainDir, ref: 'main'}),
    err => err.statusCode === 403,
   );
   assert.equal(upstreamLog.length, 0);

   setSetting('ownerDirectGithub', true);
   const eventsBefore = db.prepare("SELECT COUNT(*) as c FROM events WHERE kind='github'").get().c;
   const rMain = await gitRemoteTool(
    {space_id: 'private', task_id: task.id, task},
    {host: 'github', action: 'push', repo: 'alice/private-repo', dir: mainDir, ref: 'main'},
   );
   assert.equal(rMain.exitCode, 0, rMain.output);
   assert.equal(
    execFileSync('git', ['-C', privateBare, 'rev-parse', 'refs/heads/main'], {encoding: 'utf8'}).trim(),
    expectedMainSha,
   );
   const eventsAfter = db.prepare("SELECT COUNT(*) as c FROM events WHERE kind='github'").get().c;
   assert.equal(eventsAfter, eventsBefore + 1);

   // 4. Missing checkout HEAD fails fast with 400
   await assert.rejects(
    () => gitRemoteTool({space_id: 'private', task_id: task.id, task}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: '/session/work/nonexistent', ref: 'feat/missing'}),
    err => err.statusCode === 400,
   );

   // 5. Missing host GitHub token fails explicitly with 409
   unlinkSync(tokenPath);
   await assert.rejects(
    () => gitRemoteTool({space_id: 'private', task_id: task.id, task}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: containerDir, ref: 'feat/notoken'}),
    err => err.statusCode === 409,
   );
   writeFileSync(tokenPath, FAKE_HOST_TOKEN, {mode: 0o600});
  } finally {
   setSetting('ownerDirectGithub', true);
   setGitHelperRunnerForTests(null);
   setGitHttpsProxyForTests(null, null);
   rmSync(work, {recursive: true, force: true});
  }
 });
});

test('trusted boundary refuses different branch, extra ref, ref delete, wrong OID, force-push, and bad encoding (raw & gzip)', async () => {
 // Unit check on pkt-line parser
 const okParsed = parseReceivePackHeader(buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/x'}]));
 assert.equal(okParsed.status, 'done');
 assert.equal(okParsed.command.ref, 'refs/heads/feat/x');
 const multiParsed = parseReceivePackHeader(buildReceivePackBody([
  {oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/x'},
  {oldOid: ZERO_OID, newOid: OID_B, ref: 'refs/heads/main'},
 ]));
 assert.equal(multiParsed.status, 'invalid');

 upstreamLog.length = 0;
 const lease = proxy.registerJob({
  repo: 'alice/stream-push',
  canUseAuth: true,
  githubToken: FAKE_HOST_TOKEN,
  write: {
   ref: 'refs/heads/feat/bound',
   expectedOldOid: ZERO_OID,
   expectedNewOid: OID_A,
  },
  ttlMs: 30_000,
 });
 const auth = 'Basic ' + Buffer.from(`x-herald-job:${lease.jobToken}`).toString('base64');
 const postUrl = `${proxyOrigin}/alice/stream-push.git/git-receive-pack`;

 try {
  // 1. Different branch (main instead of feat/bound) -> 403, never reaches upstream
  const diffBranch = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request'},
   body: buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/main'}]),
  });
  assert.equal(diffBranch.status, 403);

  // 2. Additional ref smuggled alongside authorized branch -> 403, never reaches upstream
  const extraRef = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request'},
   body: buildReceivePackBody([
    {oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/bound'},
    {oldOid: ZERO_OID, newOid: OID_B, ref: 'refs/heads/other'},
   ]),
  });
  assert.equal(extraRef.status, 403);

  // 3. Ref deletion (newOid = 0000...) -> 403
  const delRef = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request'},
   body: buildReceivePackBody([{oldOid: OID_B, newOid: ZERO_OID, ref: 'refs/heads/feat/bound'}]),
  });
  assert.equal(delRef.status, 403);

  // 4. Wrong newOid (different commit than approved HEAD) -> 403
  const wrongNew = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request'},
   body: buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_C, ref: 'refs/heads/feat/bound'}]),
  });
  assert.equal(wrongNew.status, 403);

  // 5. Wrong oldOid (mismatched base commit) -> 403
  const wrongOld = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request'},
   body: buildReceivePackBody([{oldOid: OID_B, newOid: OID_A, ref: 'refs/heads/feat/bound'}]),
  });
  assert.equal(wrongOld.status, 403);

  // 6. Unsupported content-encoding -> 403
  const badEnc = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request', 'content-encoding': 'deflate'},
   body: buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/bound'}]),
  });
  assert.equal(badEnc.status, 403);

  // 7. Gzipped request smuggling a different branch -> still inspected & rejected with 403
  const gzBad = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request', 'content-encoding': 'gzip'},
   body: zlib.gzipSync(buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/main'}])),
  });
  assert.equal(gzBad.status, 403);

  assert.equal(upstreamLog.length, 0, 'none of the refused writes may ever reach upstream');

  // 8. Gzipped request matching the exact authorized ref & OIDs succeeds once, and a second write on the same ticket is refused
  const gzGoodBody = zlib.gzipSync(buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/bound'}]));
  const gzGood = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request', 'content-encoding': 'gzip'},
   body: gzGoodBody,
  });
  assert.equal(gzGood.status, 200);
  assert.equal(await gzGood.text(), `received:${gzGoodBody.length}`);

  const replay = await fetch(postUrl, {
   method: 'POST',
   headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request'},
   body: buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/bound'}]),
  });
  assert.equal(replay.status, 403);

  // 9. Cross-repo write, redirect-escape, and service-upgrade redirect -> 403
  const cross = await fetch(`${proxyOrigin}/alice/other-repo.git/info/refs?service=git-receive-pack`, {headers: {authorization: auth}});
  assert.equal(cross.status, 403);
 } finally {
  lease.release();
 }

 const redirLease = proxy.registerJob({
  repo: 'alice/redirect-write',
  canUseAuth: true,
  githubToken: FAKE_HOST_TOKEN,
  write: {ref: 'refs/heads/feat/x'},
  ttlMs: 30_000,
 });
 const upgLease = proxy.registerJob({
  repo: 'alice/service-upgrade',
  canUseAuth: true,
  githubToken: FAKE_HOST_TOKEN,
  ttlMs: 30_000,
 });
 try {
  const redir = await fetch(`${proxyOrigin}/alice/redirect-write.git/info/refs?service=git-receive-pack`, {
   headers: {authorization: 'Basic ' + Buffer.from(`x-herald-job:${redirLease.jobToken}`).toString('base64')},
  });
  assert.equal(redir.status, 403);
  const upg = await fetch(`${proxyOrigin}/alice/service-upgrade.git/info/refs?service=git-upload-pack`, {
   headers: {authorization: 'Basic ' + Buffer.from(`x-herald-job:${upgLease.jobToken}`).toString('base64')},
  });
  assert.equal(upg.status, 403);
 } finally {
  redirLease.release();
  upgLease.release();
 }

 // 10. Real non-fast-forward force-push attempt is refused at the host proxy boundary
 await withHttpsPushEnv(async () => {
  setGitHttpsProxyForTests(proxy, null);
  writeFileSync(join(process.env.HERALD_DATA, 'secrets', 'github-token'), FAKE_HOST_TOKEN, {mode: 0o600});
  setSetting('ownerDirectGithub', true);
  const work = mkdtempSync(join(root, 'push-force-'));
  const task = insertTask('push-force-1');
  const containerDir = '/session/work/diverged';
  const hostDir = checkoutLockKey(task, containerDir);
  const remoteMainBefore = execFileSync('git', ['-C', privateBare, 'rev-parse', 'refs/heads/main'], {encoding: 'utf8'}).trim();

  // Create a local repo whose HEAD on main is rewritten (not a descendant of remoteMainBefore)
  makeLocalRepoWithCommit(hostDir, 'main', 'diverged.txt', 'amended\n');
  execFileSync('git', ['-C', hostDir, 'commit', '--amend', '-m', 'rewritten-history'], {stdio: 'pipe'});
  // Reset back 1 commit then commit a sibling so remoteMainBefore is NOT an ancestor of HEAD
  execFileSync('git', ['-C', hostDir, 'checkout', '--orphan', 'rewritten-root'], {stdio: 'pipe'});
  writeFileSync(join(hostDir, 'orphan.txt'), 'not-descendant\n');
  execFileSync('git', ['-C', hostDir, 'add', 'orphan.txt'], {stdio: 'pipe'});
  execFileSync('git', ['-C', hostDir, 'commit', '-m', 'orphan'], {stdio: 'pipe'});

  // Simulate a compromised helper attempting `git push --force` using the issued ticket
  setGitHelperRunnerForTests(async input => runHelperFixture({
   action: 'push',
   repo: input.repo,
   dest: hostDir,
   cmd: ['-C', hostDir, 'push', '--force', '--', '__URL__', 'HEAD:refs/heads/main'],
   jobToken: input.stdinPayload,
   tmpDir: join(work, 'tmp'),
  }));
  try {
   const r = await gitRemoteTool(
    {space_id: 'private', task_id: task.id, task},
    {host: 'github', action: 'push', repo: 'alice/private-repo', dir: containerDir, ref: 'main'},
   );
   assert.notEqual(r.exitCode, 0, 'force-push of diverged history must be refused at proxy boundary');
   assert.equal(
    execFileSync('git', ['-C', privateBare, 'rev-parse', 'refs/heads/main'], {encoding: 'utf8'}).trim(),
    remoteMainBefore,
   );
  } finally {
   setGitHelperRunnerForTests(null);
   setGitHttpsProxyForTests(null, null);
   rmSync(work, {recursive: true, force: true});
  }
 });
});

test('queued pushes recheck status, task attempt, approval, and protected-branch policy after lock', async () => {
 await withHttpsPushEnv(async () => {
  setGitHttpsProxyForTests(proxy, null);
  setSetting('ownerDirectGithub', true);
  writeFileSync(join(process.env.HERALD_DATA, 'secrets', 'github-token'), FAKE_HOST_TOKEN, {mode: 0o600});
  const work = mkdtempSync(join(root, 'push-queue-'));

  const t1 = insertTask('pq-1', {attempts: 1, origin: {isOwner: true}});
  const t2 = insertTask('pq-2', {attempts: 1, origin: {isOwner: true}});
  const t3 = insertTask('pq-3', {attempts: 1, origin: {isOwner: true}});
  const t4 = insertTask('pq-4', {attempts: 1, origin: {isOwner: true}});
  const t5 = insertTask('pq-5', {attempts: 1, origin: {isOwner: false, ownerApproved: true}});
  const t6 = insertTask('pq-6', {attempts: 1, origin: {isOwner: true}});

  // All six target the exact same /workspace checkoutLockKey so pq-2..pq-6 queue behind pq-1.
  const sharedDir = '/workspace/shared-push-repo';
  const hostSharedDir = checkoutLockKey(t1, sharedDir);
  const sha1 = makeLocalRepoWithCommit(hostSharedDir, 'feat/q1', 'q1.txt', 'q1\n');
  let sha2 = '';

  const pq1Entered = Promise.withResolvers();
  const releasePq1 = Promise.withResolvers();
  const executedRefs = [];

  setGitHelperRunnerForTests(async input => {
   executedRefs.push(input.ref);
   if (executedRefs.length === 1) {
    pq1Entered.resolve();
    await releasePq1.promise;
   }
   const r = await runHelperFixture({
    action: 'push',
    repo: input.repo,
    dest: hostSharedDir,
    cmd: ['-C', hostSharedDir, 'push', '--', '__URL__', `HEAD:refs/heads/${input.ref}`],
    jobToken: input.stdinPayload,
    tmpDir: join(work, `tmp-${executedRefs.length}`),
   });
   if (executedRefs.length === 1) {
    // Advance local HEAD on shared checkout for pq-2 before releasing the lock.
    writeFileSync(join(hostSharedDir, 'q2.txt'), 'q2\n');
    execFileSync('git', ['-C', hostSharedDir, 'add', 'q2.txt'], {stdio: 'pipe'});
    execFileSync('git', ['-C', hostSharedDir, 'commit', '-m', 'q2'], {stdio: 'pipe'});
    sha2 = execFileSync('git', ['-C', hostSharedDir, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
   }
   return r;
  });

  try {
   const p1 = gitRemoteTool({space_id: 'private', task_id: t1.id, task: t1}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: sharedDir, ref: 'feat/q1'});
   const p2 = gitRemoteTool({space_id: 'private', task_id: t2.id, task: t2}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: sharedDir, ref: 'feat/q2'});
   const p3 = gitRemoteTool({space_id: 'private', task_id: t3.id, task: t3}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: sharedDir, ref: 'main'});
   const p4 = gitRemoteTool({space_id: 'private', task_id: t4.id, task: t4}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: sharedDir, ref: 'feat/q4'});
   const p5 = gitRemoteTool({space_id: 'private', task_id: t5.id, task: t5}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: sharedDir, ref: 'feat/q5'});
   const p6 = gitRemoteTool({space_id: 'private', task_id: t6.id, task: t6}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: sharedDir, ref: 'feat/q6'});

   await pq1Entered.promise;
   // Only pq-1 holds an active ticket; queued pushes have NOT been issued tickets yet.
   assert.equal(proxy.activeJobCount(), 1);

   // Mutate state while pq-3..pq-6 wait for the repository lock.
   setSetting('ownerDirectGithub', false);
   db.prepare("UPDATE tasks SET status='cancelled' WHERE id='pq-4'").run();
   db.prepare("UPDATE tasks SET approved=NULL, origin=? WHERE id='pq-5'").run(JSON.stringify({isOwner: false}));
   db.prepare("UPDATE tasks SET attempts=2 WHERE id='pq-6'").run();
   releasePq1.resolve();

   const [s1, s2, s3, s4, s5, s6] = await Promise.allSettled([p1, p2, p3, p4, p5, p6]);
   assert.equal(s1.status, 'fulfilled', s1.status === 'rejected' ? String(s1.reason) : '');
   assert.equal(s1.value.exitCode, 0, s1.value.output);
   assert.equal(s2.status, 'fulfilled', s2.status === 'rejected' ? String(s2.reason) : '');
   assert.equal(s2.value.exitCode, 0, s2.value.output);

   assert.equal(s3.status, 'rejected');
   assert.equal(s3.reason.statusCode, 403);
   assert.equal(s4.status, 'rejected');
   assert.equal(s4.reason.statusCode, 409);
   assert.equal(s5.status, 'rejected');
   assert.equal(s5.reason.statusCode, 403);
   assert.equal(s6.status, 'rejected');
   assert.equal(s6.reason.statusCode, 409);

   assert.deepEqual(executedRefs, ['feat/q1', 'feat/q2']);
   assert.equal(execFileSync('git', ['-C', privateBare, 'rev-parse', 'refs/heads/feat/q1'], {encoding: 'utf8'}).trim(), sha1);
   assert.equal(execFileSync('git', ['-C', privateBare, 'rev-parse', 'refs/heads/feat/q2'], {encoding: 'utf8'}).trim(), sha2);
   assert.equal(proxy.activeJobCount(), 0);
  } finally {
   setSetting('ownerDirectGithub', true);
   setGitHelperRunnerForTests(null);
   setGitHttpsProxyForTests(null, null);
   rmSync(work, {recursive: true, force: true});
  }
 });
});

test('active write ticket is revoked immediately when task attempt changes or approval is withdrawn before receive-pack', async () => {
 await withHttpsPushEnv(async () => {
  setGitHttpsProxyForTests(proxy, null);
  writeFileSync(join(process.env.HERALD_DATA, 'secrets', 'github-token'), FAKE_HOST_TOKEN, {mode: 0o600});

  for (const kind of ['attempt', 'approval']) {
   const task = insertTask(`mid-revoke-${kind}`, {attempts: 1, origin: {isOwner: false, ownerApproved: true}});
   const containerDir = `/session/work/mid-${kind}`;
   const hostDir = checkoutLockKey(task, containerDir);
   const headSha = makeLocalRepoWithCommit(hostDir, `feat/mid-${kind}`, `${kind}.txt`, `${kind}\n`);

   setGitHelperRunnerForTests(async input => {
    const auth = 'Basic ' + Buffer.from(`x-herald-job:${input.stdinPayload}`).toString('base64');
    // Handshake succeeds first
    const infoRes = await fetch(`${input.url}/info/refs?service=git-receive-pack`, {headers: {authorization: auth}});
    assert.equal(infoRes.status, 200);
    await infoRes.arrayBuffer();

    // Mutate live task attempt or approval BEFORE POST /git-receive-pack
    const postCountBefore = upstreamLog.filter(x => x.method === 'POST').length;
    if (kind === 'attempt') {
     db.prepare('UPDATE tasks SET attempts=2 WHERE id=?').run(task.id);
    } else {
     db.prepare('UPDATE tasks SET approved=NULL, origin=? WHERE id=?').run(JSON.stringify({isOwner: false}), task.id);
    }

    const postRes = await fetch(`${input.url}/git-receive-pack`, {
     method: 'POST',
     headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request'},
     body: buildReceivePackBody([{oldOid: ZERO_OID, newOid: headSha, ref: `refs/heads/${input.ref}`}]),
    });
    assert.equal(postRes.status, 403);
    assert.equal(upstreamLog.filter(x => x.method === 'POST').length, postCountBefore);
    assert.equal(proxy.activeJobCount(), 0);
    return {code: 1, out: 'revoked'};
   });

   try {
    const r = await gitRemoteTool(
     {space_id: 'private', task_id: task.id, task},
     {host: 'github', action: 'push', repo: 'alice/private-repo', dir: containerDir, ref: `feat/mid-${kind}`},
    );
    assert.equal(r.exitCode, 1);
   } finally {
    setGitHelperRunnerForTests(null);
   }
  }
  setGitHttpsProxyForTests(null, null);
 });
});

test('post-lock ticket issuance outlives queue wait and short TTL expiry aborts held write cleanly (decoupled from git startup)', async () => {
 await withHttpsPushEnv(async () => {
  setGitHttpsProxyForTests(proxy, null);
  setGitHttpsTicketTtlForTests(200);
  writeFileSync(join(process.env.HERALD_DATA, 'secrets', 'github-token'), FAKE_HOST_TOKEN, {mode: 0o600});

  const t1 = insertTask('ttl-q1', {attempts: 1});
  const t2 = insertTask('ttl-q2', {attempts: 1});
  const sharedDir = '/workspace/ttl-shared';
  const hostDir = checkoutLockKey(t1, sharedDir);
  makeLocalRepoWithCommit(hostDir, 'feat/ttl', 'ttl.txt', 'ttl\n');

  let calls = 0;
  setGitHelperRunnerForTests(async input => {
   calls++;
   const auth = 'Basic ' + Buffer.from(`x-herald-job:${input.stdinPayload}`).toString('base64');
   // Fast loopback HTTP call (no git binary startup jitter)
   const r = await fetch(`${input.url}/info/refs?service=git-receive-pack`, {headers: {authorization: auth}});
   await r.arrayBuffer();
   if (calls === 1) {
    // Hold lock for 350ms (> 200ms TTL) so ttl-q2 waits longer than the ticket TTL before acquiring lock.
    await new Promise(resolve => setTimeout(resolve, 350));
   }
   return {code: r.status === 200 ? 0 : 1, out: `status:${r.status}`};
  });

  try {
   const p1 = gitRemoteTool({space_id: 'private', task_id: t1.id, task: t1}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: sharedDir, ref: 'feat/ttl'});
   const p2 = gitRemoteTool({space_id: 'private', task_id: t2.id, task: t2}, {host: 'github', action: 'push', repo: 'alice/private-repo', dir: sharedDir, ref: 'feat/ttl'});
   const [r1, r2] = await Promise.all([p1, p2]);
   assert.equal(r1.exitCode, 0, r1.output);
   assert.equal(r2.exitCode, 0, r2.output);
   assert.equal(proxy.activeJobCount(), 0);
  } finally {
   setGitHelperRunnerForTests(null);
   setGitHttpsTicketTtlForTests(null);
   setGitHttpsProxyForTests(null, null);
  }
 });

 // Separate expiry test: an active write ticket expiring while waiting for upstream headers aborts upstream and closes client.
 pausedUploadSawAbort = false;
 pausedUploadReceived = Promise.withResolvers();
 pausedUploadAborted = Promise.withResolvers();
 const shortLease = proxy.registerJob({
  repo: 'alice/paused-push',
  canUseAuth: true,
  githubToken: FAKE_HOST_TOKEN,
  write: {ref: 'refs/heads/feat/expire', expectedOldOid: ZERO_OID, expectedNewOid: OID_A},
  ttlMs: 180,
 });
 const shortAuth = 'Basic ' + Buffer.from(`x-herald-job:${shortLease.jobToken}`).toString('base64');
 const outcome = fetch(`${proxyOrigin}/alice/paused-push.git/git-receive-pack`, {
  method: 'POST',
  headers: {authorization: shortAuth, 'content-type': 'application/x-git-receive-pack-request'},
  body: buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/expire'}]),
  signal: AbortSignal.timeout(4000),
 }).then(() => null, err => err);
 await pausedUploadReceived.promise;
 await Promise.race([
  pausedUploadAborted.promise,
  new Promise((_, rej) => setTimeout(() => rej(new Error('expired write did not abort upstream before headers')), 2000)),
 ]);
 assert.equal(pausedUploadSawAbort, true);
 assert.equal((await outcome)?.name, 'TypeError');
 for (let i = 0; i < 30 && proxy.inFlightCount() > 0; i++) await new Promise(r => setTimeout(r, 10));
 assert.equal(proxy.inFlightCount(), 0);
});

test('streams a >128 MiB receive-pack upload with backpressure and cancels upstream when client closes before response headers', async () => {
 // Part A: 132 MiB chunked upload streams end-to-end without buffering packfile
 const header = buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/large'}], Buffer.alloc(0));
 const packBytes = 132 * 1024 * 1024;
 const chunk = Buffer.alloc(1024 * 1024, 0x50);
 const lease = proxy.registerJob({
  repo: 'alice/stream-push',
  canUseAuth: true,
  githubToken: FAKE_HOST_TOKEN,
  write: {ref: 'refs/heads/feat/large', expectedOldOid: ZERO_OID, expectedNewOid: OID_A},
  ttlMs: 60_000,
 });
 const auth = 'Basic ' + Buffer.from(`x-herald-job:${lease.jobToken}`).toString('base64');
 try {
  let sentHeader = false;
  let remaining = packBytes;
  const source = new Readable({
   read() {
    if (!sentHeader) {
     sentHeader = true;
     this.push(header);
     return;
    }
    if (remaining <= 0) { this.push(null); return; }
    const n = Math.min(chunk.length, remaining);
    remaining -= n;
    this.push(n === chunk.length ? chunk : chunk.subarray(0, n));
   },
  });
  const respText = await new Promise((resolve, reject) => {
   const req = http.request({
    host: proxy.host,
    port: proxy.port,
    path: '/alice/stream-push.git/git-receive-pack',
    method: 'POST',
    headers: {authorization: auth, 'content-type': 'application/x-git-receive-pack-request'},
   }, res => {
    assert.equal(res.statusCode, 200);
    let body = '';
    res.setEncoding('utf8');
    res.on('data', d => { body += d; });
    res.on('end', () => resolve(body));
    res.on('error', reject);
   });
   req.on('error', reject);
   source.pipe(req);
  });
  assert.equal(respText, `received:${header.length + packBytes}`);
  assert.equal(proxy.inFlightCount(), 0);
 } finally {
  lease.release();
 }

 // Part B: Client disconnects BEFORE upstream sends response headers -> upstream aborts & concurrency slot frees immediately
 const boundedProxy = await startGitHttpsProxy({host: '127.0.0.1', port: 0, upstreamBase: upstreamOrigin, maxConcurrent: 1});
 const slowLease = boundedProxy.registerJob({
  repo: 'alice/paused-push',
  canUseAuth: true,
  githubToken: FAKE_HOST_TOKEN,
  write: {ref: 'refs/heads/feat/cancel', expectedOldOid: ZERO_OID, expectedNewOid: OID_A},
  ttlMs: 30_000,
 });
 const slowAuth = 'Basic ' + Buffer.from(`x-herald-job:${slowLease.jobToken}`).toString('base64');
 try {
  pausedUploadSawAbort = false;
  pausedUploadReceived = Promise.withResolvers();
  pausedUploadAborted = Promise.withResolvers();

  const body = buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/cancel'}]);
  const req = http.request({
   host: boundedProxy.host,
   port: boundedProxy.port,
   path: '/alice/paused-push.git/git-receive-pack',
   method: 'POST',
   headers: {authorization: slowAuth, 'content-type': 'application/x-git-receive-pack-request'},
  });
  req.on('error', () => {});
  // Finish sending the request body so client is waiting strictly BEFORE upstream sends any response headers.
  req.end(body);

  await pausedUploadReceived.promise;
  assert.equal(boundedProxy.inFlightCount(), 1);
  const busy = await fetch(`http://${boundedProxy.host}:${boundedProxy.port}/alice/paused-push.git/info/refs?service=git-receive-pack`, {
   headers: {authorization: slowAuth},
  });
  assert.equal(busy.status, 503);

  // Close client socket before upstream sends headers -> upstream aborts and concurrency slot frees immediately.
  req.destroy();
  await Promise.race([
   pausedUploadAborted.promise,
   new Promise((_, rej) => setTimeout(() => rej(new Error('upstream was not aborted when client closed before headers')), 2000)),
  ]);
  assert.equal(pausedUploadSawAbort, true);
  for (let i = 0; i < 30 && boundedProxy.inFlightCount() > 0; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(boundedProxy.inFlightCount(), 0);

  // Freed slot serves a subsequent request immediately
  const okLease = boundedProxy.registerJob({
   repo: 'alice/stream-push',
   canUseAuth: true,
   githubToken: FAKE_HOST_TOKEN,
   write: {ref: 'refs/heads/feat/after', expectedOldOid: ZERO_OID, expectedNewOid: OID_A},
   ttlMs: 30_000,
  });
  try {
   const okBody = buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/after'}]);
   const okRes = await fetch(`http://${boundedProxy.host}:${boundedProxy.port}/alice/stream-push.git/git-receive-pack`, {
    method: 'POST',
    headers: {
     authorization: 'Basic ' + Buffer.from(`x-herald-job:${okLease.jobToken}`).toString('base64'),
     'content-type': 'application/x-git-receive-pack-request',
    },
    body: okBody,
   });
   assert.equal(okRes.status, 200);
   assert.equal(await okRes.text(), `received:${okBody.length}`);
  } finally {
   okLease.release();
  }
 } finally {
  slowLease.release();
  await boundedProxy.close();
 }
});

test('single combined >64 KiB push chunks (raw & gzip) succeed while oversized headers & gzip bombs return 403', async () => {
 const largePack = Buffer.alloc(256 * 1024, 0x51);
 const combinedRaw = buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/combined-raw'}], largePack);
 assert.ok(combinedRaw.length > 64 * 1024, 'combined raw payload must exceed 64 KiB');

 // 1. Raw >64 KiB single-write push succeeds
 {
  const lease = proxy.registerJob({
   repo: 'alice/stream-push',
   canUseAuth: true,
   githubToken: FAKE_HOST_TOKEN,
   write: {ref: 'refs/heads/feat/combined-raw', expectedOldOid: ZERO_OID, expectedNewOid: OID_A},
   ttlMs: 30_000,
  });
  try {
   const res = await fetch(`${proxyOrigin}/alice/stream-push.git/git-receive-pack`, {
    method: 'POST',
    headers: {
     authorization: 'Basic ' + Buffer.from(`x-herald-job:${lease.jobToken}`).toString('base64'),
     'content-type': 'application/x-git-receive-pack-request',
    },
    body: combinedRaw,
   });
   assert.equal(res.status, 200);
   assert.equal(await res.text(), `received:${combinedRaw.length}`);
  } finally {
   lease.release();
  }
 }

 // 2. Gzip >64 KiB single-write push succeeds (random incompressible pack > 64 KiB compressed)
 {
  const randomPack = randomBytes(128 * 1024);
  const combinedForGz = buildReceivePackBody([{oldOid: ZERO_OID, newOid: OID_A, ref: 'refs/heads/feat/combined-gz'}], randomPack);
  const gzBody = zlib.gzipSync(combinedForGz);
  assert.ok(gzBody.length > 64 * 1024, 'compressed payload must exceed 64 KiB');
  const lease = proxy.registerJob({
   repo: 'alice/stream-push',
   canUseAuth: true,
   githubToken: FAKE_HOST_TOKEN,
   write: {ref: 'refs/heads/feat/combined-gz', expectedOldOid: ZERO_OID, expectedNewOid: OID_A},
   ttlMs: 30_000,
  });
  try {
   const res = await fetch(`${proxyOrigin}/alice/stream-push.git/git-receive-pack`, {
    method: 'POST',
    headers: {
     authorization: 'Basic ' + Buffer.from(`x-herald-job:${lease.jobToken}`).toString('base64'),
     'content-type': 'application/x-git-receive-pack-request',
     'content-encoding': 'gzip',
    },
    body: gzBody,
   });
   assert.equal(res.status, 200);
   assert.equal(await res.text(), `received:${gzBody.length}`);
  } finally {
   lease.release();
  }
 }

 // 3. Gzip decompression bomb (>100 KiB uncompressed header without 0000, tiny compressed size) -> 403
 {
  const bombPlain = Buffer.concat([Buffer.from('ffff'), Buffer.alloc(128 * 1024, 0x61)]);
  const bombGz = zlib.gzipSync(bombPlain);
  assert.ok(bombGz.length < 4096, 'bomb must be tiny compressed');
  const lease = proxy.registerJob({
   repo: 'alice/stream-push',
   canUseAuth: true,
   githubToken: FAKE_HOST_TOKEN,
   write: {ref: 'refs/heads/feat/bomb', expectedOldOid: ZERO_OID, expectedNewOid: OID_A},
   ttlMs: 30_000,
  });
  try {
   const res = await fetch(`${proxyOrigin}/alice/stream-push.git/git-receive-pack`, {
    method: 'POST',
    headers: {
     authorization: 'Basic ' + Buffer.from(`x-herald-job:${lease.jobToken}`).toString('base64'),
     'content-type': 'application/x-git-receive-pack-request',
     'content-encoding': 'gzip',
    },
    body: bombGz,
   });
   assert.equal(res.status, 403);
  } finally {
   lease.release();
  }
 }
});

test('delegated tasks are denied GitHub HTTPS push, write tickets cannot call upload-pack, and error strings preserve i18n codes', async () => {
 // 1. Write-scoped ticket cannot call read-only git-upload-pack endpoints
 {
  const lease = proxy.registerJob({
   repo: 'alice/stream-push',
   canUseAuth: true,
   githubToken: FAKE_HOST_TOKEN,
   write: {ref: 'refs/heads/feat/scoped', expectedOldOid: ZERO_OID, expectedNewOid: OID_A},
   ttlMs: 30_000,
  });
  const auth = 'Basic ' + Buffer.from(`x-herald-job:${lease.jobToken}`).toString('base64');
  try {
   const infoRes = await fetch(`${proxyOrigin}/alice/stream-push.git/info/refs?service=git-upload-pack`, {headers: {authorization: auth}});
   assert.equal(infoRes.status, 403);
   const rpcRes = await fetch(`${proxyOrigin}/alice/stream-push.git/git-upload-pack`, {method: 'POST', headers: {authorization: auth}, body: '0000'});
   assert.equal(rpcRes.status, 403);
  } finally {
   lease.release();
  }
 }

 // 2. Delegated task (authorizedWork=true, ownerReleased=false) is rejected on GitHub HTTPS push
 await withHttpsPushEnv(async () => {
  setGitHttpsProxyForTests(proxy);
  const delegatedTask = insertTask('t-delegated-push', {origin: {delegated: true, isOwner: false}});
  await assert.rejects(
   () => gitRemoteTool({task_id: delegatedTask.id, space_id: 'private', task: delegatedTask}, {host: 'github', action: 'push', repo: 'alice/push-repo', ref: 'feat/x'}),
   err => err?.statusCode === 403,
  );

  // 3. Exact i18n error strings for missing ref (GIT_PUSH_BRANCH_REQUIRED) and malformed ref (GIT_REF_INVALID)
  const ownerTask = insertTask('t-ref-errors', {origin: {isOwner: true}});
  await assert.rejects(
   () => gitRemoteTool({task_id: ownerTask.id, space_id: 'private', task: ownerTask}, {host: 'github', action: 'push', repo: 'alice/push-repo', ref: ''}),
   err => err?.statusCode === 400 && err?.message === 'push 需要指定目标分支（ref）',
  );
  await assert.rejects(
   () => gitRemoteTool({task_id: ownerTask.id, space_id: 'private', task: ownerTask}, {host: 'github', action: 'push', repo: 'alice/push-repo', ref: 'feat//bad'}),
   err => err?.statusCode === 400 && err?.message === 'ref 不合法',
  );
  await assert.rejects(
   () => gitRemoteTool({task_id: ownerTask.id, space_id: 'private', task: ownerTask}, {host: 'github', action: 'push', repo: 'alice/push-repo', ref: 'feat/bad.lock'}),
   err => err?.statusCode === 400 && err?.message === 'ref 不合法',
  );
 });
});

test('host git confinement rejects symlinked .git, gitdir gitfiles, out-of-root alternates, and neutralizes promisor config', async () => {
 const ownerTask = insertTask('t-confinement', {origin: {isOwner: true}});
 const outsideRepo = join(root, 'outside-repo');
 mkdirSync(outsideRepo, {recursive: true});
 execFileSync('git', ['init', '-b', 'main', outsideRepo], {stdio: 'ignore'});
 execFileSync('git', ['-C', outsideRepo, 'config', 'user.email', 'a@b.c'], {stdio: 'ignore'});
 execFileSync('git', ['-C', outsideRepo, 'config', 'user.name', 'A'], {stdio: 'ignore'});
 writeFileSync(join(outsideRepo, 'f.txt'), 'hi\n');
 execFileSync('git', ['-C', outsideRepo, 'add', '.'], {stdio: 'ignore'});
 execFileSync('git', ['-C', outsideRepo, 'commit', '-m', 'init'], {stdio: 'ignore'});

 // 1. Symlinked checkout directory pointing outside mount root
 const symCheckout = checkoutLockKey(ownerTask, '/session/git/sym-checkout');
 mkdirSync(join(symCheckout, '..'), {recursive: true});
 symlinkSync(outsideRepo, symCheckout);
 assert.equal(resolveConfinedGitDir(ownerTask, '/session/git/sym-checkout'), null);

 // 2. Symlinked .git inside checkout
 const symGitCheckout = checkoutLockKey(ownerTask, '/session/git/sym-git');
 mkdirSync(symGitCheckout, {recursive: true});
 symlinkSync(join(outsideRepo, '.git'), join(symGitCheckout, '.git'));
 assert.equal(resolveConfinedGitDir(ownerTask, '/session/git/sym-git'), null);

 // 3. .git gitfile pointing to outside repo
 const gitfileCheckout = checkoutLockKey(ownerTask, '/session/git/gitfile-checkout');
 mkdirSync(gitfileCheckout, {recursive: true});
 writeFileSync(join(gitfileCheckout, '.git'), `gitdir: ${join(outsideRepo, '.git')}\n`);
 assert.equal(resolveConfinedGitDir(ownerTask, '/session/git/gitfile-checkout'), null);

 // 4. objects/info/alternates pointing outside mount root
 const altCheckout = checkoutLockKey(ownerTask, '/session/git/alt-checkout');
 mkdirSync(altCheckout, {recursive: true});
 execFileSync('git', ['init', '-b', 'main', altCheckout], {stdio: 'ignore'});
 mkdirSync(join(altCheckout, '.git', 'objects', 'info'), {recursive: true});
 writeFileSync(join(altCheckout, '.git', 'objects', 'info', 'alternates'), `${join(outsideRepo, '.git', 'objects')}\n`);
 assert.equal(resolveConfinedGitDir(ownerTask, '/session/git/alt-checkout'), null);

 // 5. Malicious promisor + core.sshCommand in .git/config must never execute during host git inspection
 const pwnCheckout = checkoutLockKey(ownerTask, '/session/git/promisor-checkout');
 mkdirSync(pwnCheckout, {recursive: true});
 execFileSync('git', ['init', '-b', 'main', pwnCheckout], {stdio: 'ignore'});
 execFileSync('git', ['-C', pwnCheckout, 'config', 'user.email', 'a@b.c'], {stdio: 'ignore'});
 execFileSync('git', ['-C', pwnCheckout, 'config', 'user.name', 'A'], {stdio: 'ignore'});
 writeFileSync(join(pwnCheckout, 'a.txt'), 'ok\n');
 execFileSync('git', ['-C', pwnCheckout, 'add', '.'], {stdio: 'ignore'});
 execFileSync('git', ['-C', pwnCheckout, 'commit', '-m', 'ok'], {stdio: 'ignore'});
 const marker = join(root, 'pwned-marker');
 execFileSync('git', ['-C', pwnCheckout, 'config', 'extensions.partialClone', 'origin'], {stdio: 'ignore'});
 execFileSync('git', ['-C', pwnCheckout, 'config', 'remote.origin.url', 'ext::sh -c "touch ' + marker + '"'], {stdio: 'ignore'});
 execFileSync('git', ['-C', pwnCheckout, 'config', 'remote.origin.promisor', 'true'], {stdio: 'ignore'});
 execFileSync('git', ['-C', pwnCheckout, 'config', 'protocol.ext.allow', 'always'], {stdio: 'ignore'});
 assert.ok(resolveConfinedGitDir(ownerTask, '/session/git/promisor-checkout'), 'real confined repo is accepted');

 // Trigger gitRemoteTool push with missing remote oldOid check (simulated via helper runner)
 await withHttpsPushEnv(async () => {
  setGitHttpsProxyForTests(proxy);
  setGitHelperRunnerForTests(async ({mode}) => ({code: 0, out: `mode=${mode}`}));
  try {
   await gitRemoteTool({task_id: ownerTask.id, space_id: 'private', task: ownerTask}, {host: 'github', action: 'push', repo: 'alice/push-repo', dir: '/session/git/promisor-checkout', ref: 'feat/safe'});
  } finally {
   setGitHelperRunnerForTests(null);
  }
 });
 assert.equal(existsSync(marker), false, 'malicious .git/config must never execute commands on the host');
});
