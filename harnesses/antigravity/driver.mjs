// Antigravity host driver (`agy -p --output-format stream-json` using the owner's Google OAuth login on the host).
// Keeps the OAuth token in <data>/control/agy-login (never enters the task container), exposes Herald's MCP tools
// (which execute inside the task container), parses agy 1.6 stream-json events, and posts /result or /failure.
import {execFile, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {promisify} from 'node:util';
import {AGENT, containerMcpCommand, TZ, instanceShmDir, profileEnv, root, sessionSystem, systemFor} from '../../core/sdk-base.ts';
import {notes} from './notes.mjs';

const exec = promisify(execFile);

let raw = '';
if (process.env.HERALD_INPUT) {
 raw = readFileSync(process.env.HERALD_INPUT, 'utf8');
 rmSync(process.env.HERALD_INPUT, {force: true});
} else {
 for await (const chunk of process.stdin) raw += chunk;
}
const task = JSON.parse(raw);

const BROKER_RETRY_MS = 120000;
async function brokerFetch(url, opts) {
 const until = Date.now() + BROKER_RETRY_MS;
 for (let wait = 1000; ; wait = Math.min(wait * 2, 10000)) {
  try { return await fetch(url, opts); } catch (e) {
   if ((e?.cause?.code || e?.code) !== 'ECONNREFUSED' || Date.now() + wait > until) throw e;
   await new Promise(r => setTimeout(r, wait));
  }
 }
}
const call = async (path, body) => {
 const r = await brokerFetch(task.broker + path, {
  method: body ? 'POST' : 'GET',
  headers: {authorization: `Bearer ${task.token}`, ...(body ? {'content-type': 'application/json'} : {})},
  body: body ? JSON.stringify(body) : undefined,
 });
 const d = await r.json();
 if (!r.ok) throw new Error(d.error || (task.locale === 'en' ? `Control service request failed` : '控制服务请求失败'));
 return d;
};
const redactToken = s => task.token ? String(s ?? '').split(task.token).join('[redacted]') : String(s ?? '');
const checkpoint = (kind, text) => call('/checkpoint', {executor: 'antigravity', kind, text}).catch(() => {});

const rootDir = root;
const appDir = process.env.HERALD_APP || join(import.meta.dirname, '..', '..');
const agyBin = join(rootDir, 'tools', 'antigravity', 'bin', 'agy');
const loginHome = join(rootDir, 'control', 'agy-login');
const srcCli = join(loginHome, '.gemini', 'antigravity-cli');
const sessionDir = task.home || task.sessionDir || join(rootDir, 'spaces', task.space, 'sessions', task.sessionKey || task.id);
const agyState = join(sessionDir, 'antigravity');

// Deterministic per-session HOME (space + prefix + sha256 hash) keeps agy's system-prefix path stable across turns
// so cross-turn prompt caching hits, while eliminating cross-space/truncation collisions.
// Sensitive token and mcp_config.json (containing task.token) are always removed in `finally`.
const rawKey = `${task.space || 'x'}:${task.sessionKey || task.id}`;
const safeSpace = String(task.space || 'x').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
const safePrefix = String(task.sessionKey || task.id).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32);
const safeHash = createHash('sha256').update(rawKey).digest('hex').slice(0, 12);
const runHome = join(rootDir, 'control', 'agy-homes', `${safeSpace}-${safePrefix}-${safeHash}`);
const srcGem = join(loginHome, '.gemini');
const gem = join(runHome, '.gemini');
const runCli = join(gem, 'antigravity-cli');
const TOKEN_FILE = 'antigravity-oauth-token-unified';
const MAX_ARGV_PROMPT_BYTES = 120 * 1024;
// The shared run-XXXXXX convention lets the service reclaim scratch files after a killed driver.
const secretPrefix = existsSync('/dev/shm') ? instanceShmDir('run-') : join(tmpdir(), 'herald-run-');
let secretDir;
const mcpConfigPath = join(gem, 'config', 'mcp_config.json');
let interrupted = false;
let activeChild = null;
process.on('SIGTERM', () => { interrupted = true; activeChild?.kill('SIGTERM'); });

function unlinkIfOwned(linkPath) {
 try {
  const target = readlinkSync(linkPath);
  if (target === secretDir || target.startsWith(secretDir + '/')) {
   rmSync(linkPath, {force: true});
  }
 } catch {}
}

function linkSecretFile(linkPath, secretRel) {
 const dst = join(secretDir, secretRel);
 mkdirSync(dirname(dst), {recursive: true, mode: 0o700});
 rmSync(linkPath, {force: true});
 symlinkSync(dst, linkPath);
 return dst;
}

function prepareRun() {
 secretDir = mkdtempSync(secretPrefix);
 writeFileSync(secretDir + '.pid', String(process.pid), {mode: 0o600, flag: 'wx'});
 mkdirSync(agyState, {recursive: true});
 for (const d of [runHome, runCli, join(gem, 'config')]) {
  mkdirSync(d, {recursive: true, mode: 0o700});
 }
 let srcTokenMtime = 0, initialCopyMtime = 0;
 // Copy non-sensitive markers into runHome, and place OAuth token + unified-session marker in tmpfs secretDir (0o700)
 // symlinked into runHome so secret bytes never rest on persistent disk while keeping HOME stable for prompt caching.
 for (const rel of [
  'config/config.json',
  'config/.migrated',
  'antigravity-cli/installation_id',
  'antigravity-cli/jetski_state.pbtxt',
 ]) {
  const src = join(srcGem, rel);
  if (!existsSync(src)) continue;
  copyFileSync(src, join(gem, rel));
 }
 for (const rel of ['antigravity-unified-session', `antigravity-cli/${TOKEN_FILE}`]) {
  const src = join(srcGem, rel);
  if (!existsSync(src)) continue;
  const dst = linkSecretFile(join(gem, rel), rel);
  copyFileSync(src, dst, 0);
  if (rel === `antigravity-cli/${TOKEN_FILE}`) {
   srcTokenMtime = statSync(src).mtimeMs;
   initialCopyMtime = statSync(dst).mtimeMs;
  }
 }
 // Keep conversation history inside the task's own session dir so `--conversation` resume works across runs.
 const convStore = join(agyState, 'conversations');
 mkdirSync(convStore, {recursive: true});
 const convLink = join(runCli, 'conversations');
 let needLink = true;
 try {
  const st = lstatSync(convLink);
  if (st.isSymbolicLink() && readlinkSync(convLink) === convStore) needLink = false;
  else rmSync(convLink, {recursive: true, force: true});
 } catch {}
 if (needLink) symlinkSync(convStore, convLink);

 const convFile = join(agyState, 'conversation.json');
 const usagePrevFile = join(agyState, 'usage-prev.json');
 const resume = existsSync(convFile);
 const rules = `${systemFor(task)}\n\n${notes(task, {AGENT})}\n`;
 const {system, update} = sessionSystem(rules, join(agyState, 'system.json'), !resume);
 writeFileSync(join(gem, 'AGENTS.md'), system, {mode: 0o600});

 // Every tool call that touches files/shell goes through Herald's MCP server (container-isolated).
 // Remote HTTP MCP servers connect directly; local stdio MCP servers run inside the task's container via docker exec.
 const ownMcp = Object.fromEntries(
  (task.mcpServers || [])
   .filter(m => m?.name && m.name !== 'herald' && m.transport !== 'sse' && (m.url || (m.command && task.container)))
   .map(m => {
    if (m.url) return [m.name, {serverUrl: m.url, headers: m.headers || {}}];
    return [m.name, containerMcpCommand(task.container, m)];
   }),
 );
 const mcpConfig = {
  mcpServers: {
   herald: {
    command: process.execPath,
    args: [join(appDir, 'mcp', 'server.mjs')],
    env: {
     HERALD_MCP_CONFIG: JSON.stringify({broker: task.broker, token: task.token}),
     HERALD_PROFILE: profileEnv().HERALD_PROFILE || '',
    },
   },
   ...ownMcp,
  },
 };
 const mcpSecretPath = linkSecretFile(mcpConfigPath, 'config/mcp_config.json');
 writeFileSync(mcpSecretPath, JSON.stringify(mcpConfig, null, 1), {mode: 0o600});

 const prompt = update ? `${task.prompt}\n\n${update}` : task.prompt;
 const promptBytes = Buffer.byteLength(prompt, 'utf8');
 if (promptBytes > MAX_ARGV_PROMPT_BYTES) {
  throw new Error((task.locale === 'en' ? `Antigravity prompt exceeds the command line limit (${Math.round(promptBytes / 1024)} KB > ${MAX_ARGV_PROMPT_BYTES / 1024} KB). Shorten the context or read from a file.` : `Antigravity 提示词过长（${Math.round(promptBytes / 1024)} KB > ${MAX_ARGV_PROMPT_BYTES / 1024} KB argv 上限），请精简上下文或改用文件读取`));
 }
 const conv = resume ? JSON.parse(readFileSync(convFile, 'utf8')).id : null;
 return {conv, convFile, usagePrevFile, prompt, srcTokenMtime, initialCopyMtime};
}

const DEFAULT_MODEL = 'gemini-helium-medium';
const model = task.model || DEFAULT_MODEL;
const modelHasEffort = /(?:-(?:none|low|medium|high|xhigh|max)|\((?:none|low|medium|high|xhigh|max)\))$/i.test(model);
const validEffort = !modelHasEffort && !/orchestrator/i.test(model) && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(task.effort) ? task.effort : '';
// Forward proxy settings if configured on the host (supports AGY_HTTPS_PROXY override).
const proxyEnv = {};
for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']) {
 if (process.env[k]) proxyEnv[k] = process.env[k];
}
if (process.env.AGY_HTTPS_PROXY) {
 proxyEnv.HTTPS_PROXY = process.env.AGY_HTTPS_PROXY;
 proxyEnv.https_proxy = process.env.AGY_HTTPS_PROXY;
}
// Omit SSH_CONNECTION/SSH_CLIENT so agy reads its file-based token. Set a D-Bus address when none exists:
// without DBUS_SESSION_BUS_ADDRESS, agy 1.6 skips its keyring→file fallback (composite_token_storage.go:176)
// and fails silent auth under systemd when no SSH login session is open.
const env = {
 PATH: '/usr/local/bin:/usr/bin:/bin',
 HOME: runHome,
 DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || 'unix:path=/nonexistent',
 AGY_CLI_AUTO_COMPACT_OVERRIDE: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE || '512K',
 TZ,
 NO_COLOR: '1',
 ...proxyEnv,
};

let stderr = '', finalText = '', streamedText = '', conversation = null, events = 0;
let curStepId = null, curStepText = '', curStepDone = false, lastDoneResponse = '', doneResponses = 0;
let lastUsage = {};
let prevStepUsage = null, peakStepContext = 0;
const LEADING_SILENT = /^(?:[ \t]*(?:\[静默\]|【静默】|NO_REPLY)[ \t]*\r?\n)+/;
function stripLeadingSilent(s) {
 const m = s.match(LEADING_SILENT);
 if (!m) return s;
 const rest = s.slice(m[0].length).trim();
 return rest ? rest : s;
}
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const cacheReadField = u => num(u?.cache_read_tokens ?? u?.cache_read_input_tokens ?? u?.cached_tokens);
const cacheWriteField = u => num(u?.cache_creation_input_tokens ?? u?.cache_write_tokens);
function trackStepUsage(u) {
 if (!u || typeof u !== 'object') return;
 const curIn = num(u.input_tokens);
 const curCR = cacheReadField(u);
 const curCW = cacheWriteField(u);
 const curSum = curIn + curCR + curCW;
 if (curSum <= 0) return;
 let stepCtx = curSum;
 if (prevStepUsage) {
  const prevSum = num(prevStepUsage.input_tokens) + cacheReadField(prevStepUsage) + cacheWriteField(prevStepUsage);
  if (curSum >= prevSum) {
   const dIn = Math.max(0, curIn - num(prevStepUsage.input_tokens));
   const dCR = Math.max(0, curCR - cacheReadField(prevStepUsage));
   const dCW = Math.max(0, curCW - cacheWriteField(prevStepUsage));
   stepCtx = dIn + dCR + dCW;
  }
 }
 if (stepCtx > peakStepContext) peakStepContext = stepCtx;
 prevStepUsage = u;
 lastUsage = u;
}
function computeDeltaUsage(cur, prev) {
 if (!cur || typeof cur !== 'object') return {};
 const fields = [
  ['input_tokens', num(cur.input_tokens), num(prev?.input_tokens)],
  ['output_tokens', num(cur.output_tokens), num(prev?.output_tokens)],
  ['cache_read_tokens', cacheReadField(cur), cacheReadField(prev)],
  ['cache_creation_input_tokens', cacheWriteField(cur), cacheWriteField(prev)],
  ['total_tokens', num(cur.total_tokens), num(prev?.total_tokens)],
 ];
 const out = {};
 for (const [k, c, p] of fields) {
  const v = prev && c >= p ? c - p : c;
  if (v > 0 || k === 'input_tokens' || k === 'output_tokens') out[k] = v;
 }
 if (!out.total_tokens) out.total_tokens = (out.input_tokens || 0) + (out.cache_read_tokens || 0) + (out.cache_creation_input_tokens || 0) + (out.output_tokens || 0);
 return out;
}

const onEvent = e => {
 const id = e.conversation_id || e.init?.conversation_id || e.step_update?.conversation_id || e.result?.conversation_id;
 if (id) conversation = id;
 if (e.event === 'step_update' && e.step_update?.step_type === 'agent_response') {
  const s = e.step_update;
  const sid = s.step_id ?? s.id ?? null;
  if ((sid !== null && sid !== curStepId) || curStepDone) {
   curStepId = sid;
   curStepText = '';
   curStepDone = false;
  }
  if (typeof s.text_delta === 'string') {
   curStepText += s.text_delta;
   streamedText += s.text_delta;
  }
  if (s.state === 'DONE') {
   curStepDone = true;
   if (curStepText.trim()) {
    lastDoneResponse = curStepText.trim();
    doneResponses++;
   }
   if (s.usage) trackStepUsage(s.usage);
  }
  return;
 }
 const SKIP_CHECKPOINT_STEPS = new Set(['system_message', 'update_steps', 'update_focus']);
if (e.event === 'step_update' && e.step_update?.step_type && e.step_update.step_type !== 'agent_response' && e.step_update.state === 'DONE') {
  const s = e.step_update;
  if (s.usage) trackStepUsage(s.usage);
  const name = s.mcp_tool_name || s.tool_name || s.step_type;
  if (SKIP_CHECKPOINT_STEPS.has(name) || SKIP_CHECKPOINT_STEPS.has(s.step_type)) return;
  const rawArgs = s.args || s.input || s.arguments || (s.command ? {command: s.command} : null);
  const hasArgs = rawArgs && typeof rawArgs === 'object' && Object.keys(rawArgs).length > 0;
  if (!hasArgs && (name === 'call_mcp_tool' || name === 'run_command')) return;
  void checkpoint('tool/call', redactToken(JSON.stringify({name, arguments: hasArgs ? rawArgs : {}})).slice(0, 4000));
  return;
 }
 if (e.event === 'result' && e.result) {
  if (typeof e.result.response === 'string') finalText = e.result.response;
  if (e.result.usage) trackStepUsage(e.result.usage);
  if (finalText.trim()) void checkpoint('assistant', redactToken(finalText).slice(0, 24000));
  return;
 }
};

function runAgy(resumeId, prompt, runModel = model, runEffort = validEffort) {
 stderr = ''; finalText = ''; streamedText = ''; events = 0; lastUsage = {};
 prevStepUsage = null; peakStepContext = 0;
 curStepId = null; curStepText = ''; curStepDone = false; lastDoneResponse = ''; doneResponses = 0;
 let pending = '';
 const args = [
  '-p', prompt,
  '--model', runModel,
  ...(runEffort ? ['--effort', runEffort] : []),
  '--output-format', 'stream-json',
  '--no-server',
  '--sandbox',
  '--dangerously-skip-permissions',
  '--disable-slash-commands',
  ...(resumeId ? ['--conversation', resumeId] : []),
 ];
 const child = spawn(agyBin, args, {cwd: sessionDir, env, stdio: ['ignore', 'pipe', 'pipe']});
 activeChild = child;
 child.stdout.on('data', b => {
  pending += b.toString();
  let n;
  while ((n = pending.indexOf('\n')) >= 0) {
   const line = pending.slice(0, n);
   pending = pending.slice(n + 1);
   let e;
   try { e = JSON.parse(line); } catch { continue; }
   events++;
   onEvent(e);
  }
 });
 child.stderr.on('data', b => { stderr = (stderr + b.toString()).slice(-4000); });
 return new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('close', resolve);
 });
}

async function syncBackTokenLocked(runTok, srcTokenMtime0) {
 const dst = join(srcCli, TOKEN_FILE);
 const lockDir = join(srcCli, '.token.lock');
 mkdirSync(srcCli, {recursive: true, mode: 0o700});
 let locked = false;
 for (let i = 0; i < 20; i++) {
  try {
   mkdirSync(lockDir, {mode: 0o700});
   locked = true;
   break;
  } catch (e) {
   if (e?.code !== 'EEXIST') throw e;
   try {
    if (Date.now() - statSync(lockDir).mtimeMs > 30000) rmSync(lockDir, {recursive: true, force: true});
   } catch {}
   await new Promise(r => setTimeout(r, 100));
  }
 }
 if (!locked) return;
 const tmpDst = `${dst}.tmp-${process.pid}`;
 try {
  const curSrcMtime = existsSync(dst) ? statSync(dst).mtimeMs : 0;
  if (curSrcMtime > srcTokenMtime0) return; // a newer run already refreshed the shared token
  copyFileSync(runTok, tmpDst);
  renameSync(tmpDst, dst);
 } catch {
  rmSync(tmpDst, {force: true});
 } finally {
  rmSync(lockDir, {recursive: true, force: true});
 }
}

try {
 const {conv, convFile, usagePrevFile, prompt, srcTokenMtime, initialCopyMtime} = prepareRun();
 conversation = conv;
 let activeModel = model, activeEffort = validEffort;
 let code = await runAgy(conv, prompt, activeModel, activeEffort);
 // Auto-fallback when a saved/routed model name is no longer accepted by the installed agy CLI.
 if (!interrupted && code !== 0 && /invalid model selection/i.test(stderr) && activeModel !== DEFAULT_MODEL) {
  activeModel = DEFAULT_MODEL;
  activeEffort = '';
  code = await runAgy(conv, prompt, activeModel, activeEffort);
 }
 // Auto-heal stale conversation IDs (e.g., created before per-session conversation persistence): retry once fresh.
 if (!interrupted && code !== 0 && conv && /conversation\s+"[^"]+"\s+not found/i.test(stderr)) {
  rmSync(convFile, {force: true});
  rmSync(usagePrevFile, {force: true});
  conversation = null;
  code = await runAgy(null, prompt, activeModel, activeEffort);
 }
 if (conversation) writeFileSync(convFile, JSON.stringify({id: conversation}));
 // Sync back refreshed OAuth token atomically under a cross-process lock if agy updated it during this run.
 const runTok = join(runCli, TOKEN_FILE);
 if (existsSync(runTok)) {
  const st = statSync(runTok);
  if (st.size > 20 && st.mtimeMs > initialCopyMtime) {
   await syncBackTokenLocked(runTok, srcTokenMtime);
  }
 }
 if (!interrupted) {
  const picked = doneResponses > 1 && lastDoneResponse ? lastDoneResponse : (finalText || streamedText);
  const text = stripLeadingSilent(picked.trim()).trim();
  if (code !== 0 || !text) {
   const tail = redactToken(stderr).slice(-1500) || (task.locale === 'en' ? `No reply` : '没有答复');
   throw new Error((task.locale === 'en' ? `Antigravity did not finish (exit ${code}, ${events} events): ${tail}` : `Antigravity 未完成本轮（退出码 ${code}，事件 ${events}）：${tail}`));
  }
  let schedule = null;
  if (task.container) {
   try {
    const {stdout} = await exec('docker', ['exec', task.container, 'cat', '/tmp/herald-schedule.json'], {timeout: 5000});
    schedule = stdout.trim() ? JSON.parse(stdout) : null;
   } catch {}
  }
  let prevUsage = null;
  if (conversation && existsSync(usagePrevFile)) {
   try {
    const saved = JSON.parse(readFileSync(usagePrevFile, 'utf8'));
    if (saved?.conversation === conversation && saved?.usage) prevUsage = saved.usage;
   } catch {}
  }
  const hasUsage = num(lastUsage.total_tokens) > 0 || num(lastUsage.input_tokens) > 0 || num(lastUsage.output_tokens) > 0;
  let usage = {};
  if (hasUsage) {
   const deltaTotal = computeDeltaUsage(lastUsage, prevUsage);
   const singleCtx = peakStepContext || (num(deltaTotal.input_tokens) + cacheReadField(deltaTotal) + cacheWriteField(deltaTotal));
   usage = {contextTokens: singleCtx, total: deltaTotal};
   if (conversation) {
    try { writeFileSync(usagePrevFile, JSON.stringify({conversation, usage: lastUsage}), {mode: 0o600}); } catch {}
   }
  }
  await call('/result', {executor: 'antigravity', text, sessionId: conversation, schedule, usage});
 }
} catch (error) {
 if (!interrupted) {
  await call('/failure', {error: redactToken(error?.message || error)}).catch(() => {});
  process.exitCode = 1;
 }
} finally {
 // Remove only this run's symlinks (never clobber an overlapping run on the same session) and its tmpfs secretDir,
 // keeping runHome dir and conversations symlink for next turn's prompt cache.
 try {
  if (secretDir) {
   unlinkIfOwned(join(runCli, TOKEN_FILE));
   unlinkIfOwned(join(gem, 'antigravity-unified-session'));
   unlinkIfOwned(mcpConfigPath);
   rmSync(secretDir, {recursive: true, force: true});
   rmSync(secretDir + '.pid', {force: true});
  }
 } finally {
  if (task.container) {
   await exec('docker', ['stop', '--time', '5', task.container], {timeout: 15000}).catch(() => {});
  }
 }
}
