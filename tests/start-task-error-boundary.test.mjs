import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'herald-start-errors-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({
 agent: {name: 'Herald'},
 mode: 'personal',
 owner: {name: 'Owner'},
 defaultLocale: 'zh-CN',
 extensions: [],
});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
mkdirSync(join(process.env.HERALD_DATA, 'control'), {recursive: true});
writeFileSync(join(process.env.HERALD_DATA, 'control', 'worker-ready'), '1');

const {db, now, setSetting} = await import('../core/store.ts');
const {withLocale} = await import('../core/i18n/server.ts');
const {defineExtension} = await import('../core/sdk.ts');
const {extensions} = await import('../core/extensions.ts');
const {harnesses} = await import('../core/harness-registry.ts');
const {startFailureMessage, StartUserError, startTaskInner} = await import('../core/tasks/start.ts');

after(() => {
 try { db.close(); } catch {}
 rmSync(root, {recursive: true, force: true});
});

test('startFailureMessage separates stages in both locales and rejects duck-typed errors from untrusted hooks', () => {
 withLocale('zh-CN', () => {
  assert.equal(startFailureMessage('prompt', 'host', 'Antigravity', new TypeError('messageNotes.warm is not a function')), '准备任务上下文失败');
  assert.equal(startFailureMessage('prompt', 'host', 'Antigravity', Object.assign(new Error('forged leak'), {userFacing: true})), '准备任务上下文失败');
  assert.equal(startFailureMessage('prepare', 'host', 'Antigravity'), 'Antigravity 工具容器准备失败');
  assert.equal(startFailureMessage('prepare', 'container', 'OpenCode'), '执行容器启动失败');
  assert.equal(startFailureMessage('container', 'host', 'Antigravity'), 'Antigravity 工具容器启动失败');
  assert.equal(startFailureMessage('container', 'container', 'OpenCode'), '执行容器启动失败');
  assert.equal(startFailureMessage('attachments', 'host', 'Antigravity'), '加载任务附件失败');
  assert.equal(startFailureMessage('attachments', 'host', 'Antigravity', new StartUserError('无法加载本轮上传的图片，请重新上传')), '无法加载本轮上传的图片，请重新上传');
 });
 withLocale('en', () => {
  assert.equal(startFailureMessage('prompt', 'host', 'Antigravity', new TypeError('boom')), 'Could not prepare the task prompt.');
  assert.equal(startFailureMessage('prepare', 'host', 'Antigravity'), 'Could not prepare the Antigravity tool container.');
  assert.equal(startFailureMessage('prepare', 'container', 'OpenCode'), 'The task container failed to start.');
  assert.equal(startFailureMessage('container', 'host', 'Antigravity'), 'Could not start the Antigravity tool container.');
  assert.equal(startFailureMessage('container', 'container', 'OpenCode'), 'The task container failed to start.');
  assert.equal(startFailureMessage('attachments', 'host', 'Antigravity'), 'Could not load task attachments.');
  assert.equal(startFailureMessage('attachments', 'host', 'Antigravity', new StartUserError('Could not load uploaded images. Upload them again.')), 'Could not load uploaded images. Upload them again.');
 });
});

test('startTaskInner surfaces uploaded-image and prompt-stage errors accurately and cleans up worker_tokens', async () => {
 const stubDir = join(root, 'stub-harness');
 mkdirSync(stubDir, {recursive: true});
 harnesses.set('stub-container', {
  id: 'stub-container',
  label: 'StubContainer',
  description: 'Stub',
  dir: stubDir,
  launch: {where: 'container', runner: 'run.mjs'},
  ready: () => ({ok: true}),
  hasSession: () => false,
  status: () => ({}),
 });
 setSetting('execution', {main: 'stub-container'});
 mkdirSync(join(process.env.HERALD_DATA, 'spaces', 'private', 'workspace'), {recursive: true});

 const insertTask = (id, origin) => {
  const ts = now();
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,mode,status,approved,attempts,origin,created,updated)
   VALUES(?,'private','t','p','work','queued',1,0,?,?,?)`).run(id, JSON.stringify(origin), ts, ts);
  return db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 };

 // 1. On non-root hosts, prepareSessionHome fails during the container stage (EPERM on chown);
 //    verify it records the container-stage error and cleans up worker_tokens.
 //    When running as root (Linux CI), the same test exercises the full attachments & prompt stages.
 if (process.getuid?.() !== 0) {
  const cTask = insertTask('t-container-stage', {platform: 'dashboard', isOwner: true});
  assert.equal(await startTaskInner('private', cTask), false);
  const afterC = db.prepare('SELECT status, error FROM tasks WHERE id=?').get('t-container-stage');
  assert.equal(afterC.status, 'blocked');
  assert.equal(afterC.error, '执行容器启动失败');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_tokens WHERE task_id=?').get('t-container-stage').n, 0);
  return;
 }

 // 2. Missing webImages file -> preserves explicit uploaded-image error (not container launch failure) and cleans up token.
 const imgTask = insertTask('t-missing-img', {
  platform: 'dashboard', isOwner: true, webImages: [{path: 'nonexistent.png', name: 'nonexistent.png'}],
 });
 const ok1 = await startTaskInner('private', imgTask);
 assert.equal(ok1, false);
 const afterImg = db.prepare('SELECT status, error FROM tasks WHERE id=?').get('t-missing-img');
 assert.equal(afterImg.status, 'blocked');
 assert.equal(afterImg.error, '无法加载本轮上传的图片，请重新上传');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_tokens WHERE task_id=?').get('t-missing-img').n, 0);

 // 3. Prompt-stage failure (e.g. broken prompt hook) -> reports prompt preparation error, not container start failure.
 const badExt = defineExtension({
  name: 'broken-prompt-test',
  prompt: {
   system() { throw new TypeError('simulated prompt error'); },
  },
 });
 extensions.push(badExt);
 try {
  const promptTask = insertTask('t-bad-prompt', {platform: 'dashboard', isOwner: true});
  const ok2 = await startTaskInner('private', promptTask);
  assert.equal(ok2, false);
  const afterPrompt = db.prepare('SELECT status, error FROM tasks WHERE id=?').get('t-bad-prompt');
  assert.equal(afterPrompt.status, 'blocked');
  assert.equal(afterPrompt.error, '准备任务上下文失败');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_tokens WHERE task_id=?').get('t-bad-prompt').n, 0);
 } finally {
  extensions.pop();
 }
});
