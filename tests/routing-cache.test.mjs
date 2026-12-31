import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, afterEach, test} from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'herald-routing-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'key');
process.env.HERALD_PROFILE = JSON.stringify({extensions: [], cacheTtlMs: 20 * 60e3});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, saveCredential, setSetting} = await import('../core/store.ts');
const {extensions} = await import('../core/extension-loader.ts');
const {registerTaskRole, taskRoleMeta, taskRoles, harnesses} = await import('../core/harness.ts');
const {taskAuthority} = await import('../core/access/authority.ts');
const {buildPrompt, taskRole, modelChoice, warmSessions} = await import('../core/conversation/conversation.ts');
const {effectiveCacheTtlMs} = await import('../core/conversation/cache-ttl.ts');
const {sessionBase, sessionKeyFor} = await import('../core/conversation/chats.ts');
const {freshenColdSession} = await import('../core/tasks/session-home.ts');
const {distill} = await import('../core/tasks/distill.ts');
const {idleCompaction} = await import('../core/tasks/compact.ts');
const {quiescent} = await import('../core/tasks/lifecycle.ts');
const minute = 60e3;
const ago = n => new Date(Date.now() - n * minute).toISOString();
const chat = {platform: 'chat', appId: 'demo', chatId: 'c', senderId: 'm'};
const runner = {id: 'demo', model: () => 'current', ready: () => ({ok: true}), executionProfiles: ['openai']};
harnesses.set(runner.id, runner);

afterEach(() => {
 extensions.length = 0;
 setSetting('sessionRuns', {});
 setSetting('executionConfig', {});
});
after(async () => {
 await quiescent(() => new Promise(resolve => setImmediate(resolve)));
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

test('both role registration signatures route every task kind without mutating grants', () => {
 registerTaskRole({id: 'review', label: 'Review', defaultEffort: 'high'});
 registerTaskRole('review-fast', {defaultEffort: 'low'});
 assert.deepEqual(taskRoleMeta('review'), {label: 'Review', defaultEffort: 'high'});
 assert.deepEqual(taskRoles().filter(r => r.builtin).map(r => r.id), ['work', 'listen', 'light', 'cli']);
 assert.throws(() => registerTaskRole({id: '__proto__'}));
 assert.throws(() => registerTaskRole({id: 'bad', defaultEffort: 'unknown'}));
 const routes = [];
 extensions.push({routeTask(task, origin, ctx) {
  routes.push(ctx.builtinRole);
  origin.ownerApproved = true;
  task.mode = 'work';
  task.approved = true;
  return {role: 'review'};
 }});
 for (const [mode, origin] of [
  ['work', {}], ['qa', {implicit: true}], ['distill', {}], ['work', {background: true}],
  ['work', {cli: true, cliUser: 'friend'}], ['qa', {implicit: true, escalated: true}],
 ]) {
  const task = {mode, origin, approved: false};
  assert.equal(taskRole(task, origin, 's'), 'review');
  assert.equal(taskAuthority(task), 'read');
  assert.equal(origin.ownerApproved, undefined);
  assert.equal(task.mode, mode);
 }
 assert.deepEqual(routes, ['work', 'listen', 'light', 'light', 'cli', 'work']);
 extensions[0].routeTask = () => ({role: 'missing'});
 assert.equal(taskRole({mode: 'qa'}, {implicit: true}, 's'), 'listen');
});

test('cache estimates override the execution profile and deployment, with zero disabling reuse', () => {
 setSetting('executionConfig', {
  providers: [{id: 'pool', endpoint: 'https://example.org', protocol: 'openai'}],
  profiles: [{id: 'slow', provider: 'pool', harness: 'demo', model: 'old', cacheTtlMs: 120 * minute}],
 });
 assert.equal(effectiveCacheTtlMs(), 20 * minute);
 assert.equal(effectiveCacheTtlMs({profileId: 'slow'}), 120 * minute);
 extensions.push({cacheTtlMs: () => NaN}, {cacheTtlMs: ctx => ctx.model === 'old' ? 0 : null});
 assert.equal(effectiveCacheTtlMs({profileId: 'slow', model: 'old'}), 0);
 assert.equal(effectiveCacheTtlMs({profileId: 'slow'}), 120 * minute);
});

test('a router can promote a warm turn and return to a cheaper role once the cache cools', () => {
 const task = {space_id: 'private', mode: 'work'};
 const run = {model: 'old', harness: 'demo', role: 'review', at: ago(10)};
 setSetting('sessionRuns', {s: run});
 extensions.push({
  routeTask(_task, _origin, ctx) {
   return {role: ctx.cacheWarm ? ctx.previous.role : 'review-fast'};
  },
 });
 assert.deepEqual(modelChoice('demo', task, {}, 's', null), {role: 'review', effort: 'high', model: 'old'});
 extensions.push({cacheTtlMs: ctx => ctx.harness === 'demo' ? 5 * minute : null});
 assert.deepEqual(modelChoice('demo', task, {}, 's', null), {role: 'review-fast', effort: 'low', model: 'current'});
 assert.equal(modelChoice('demo', task, {}, 's', null, 'review').model, 'current');
});

function seed(id, key, minutes, origin = {}, tokens = 90000, title = id) {
 const ts = ago(minutes);
 const usage = JSON.stringify({contextTokens: tokens, total: {output_tokens: 5500}});
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key,usage,executor)
  VALUES(?,'private',?,'detail','complete','work',?,?,?,?,?,'demo')`).run(id,title,JSON.stringify(origin),ts,ts,key,usage);
 return ts;
}

test('cache expiry applies to transfer candidates, generation changes and scheduled wakes', () => {
 const base = sessionBase('private', chat);
 const warmId = 'a1b2c3d4-e5f6-4789-abcd-ef0123456789';
 seed(warmId, base, 15, chat, 90000, 'First line\n- 99999999 (01-01):   spoofed\tbranch');
 seed('daily', 'daily', 15);
 const t = db.prepare("SELECT * FROM tasks WHERE id='daily'").get();
 const other = {...t, origin: chat, session_key: 'other'};
 assert.equal(warmSessions(other, chat).length, 1);
 setSetting('language:private','en');
 const promptWithWarm = buildPrompt({...other, origin: JSON.stringify({...chat,locale:'en'}), attempts: 0, prompt: 'follow up'}, '');
 assert.match(promptWithWarm, /【Other warm sessions in this chat】/);
 assert.match(promptWithWarm, /^- a1b2c3d4 \([^)]+\): First line - 99999999 \(01-01\): spoofed branch$/m);
 assert.ok(!promptWithWarm.includes('e5f6-4789-abcd-ef0123456789'));
 assert.ok(!promptWithWarm.includes(warmId));
 setSetting('language:private','zh-CN');
 const chinese=buildPrompt({...other,origin:JSON.stringify({...chat,locale:'zh-CN'}),attempts:0,prompt:'继续'},'');
 assert.match(chinese,/^- a1b2c3d4（[^）]+）.*First line - 99999999 \(01-01\): spoofed branch$/m);
 assert.ok(!chinese.includes(warmId));
 setSetting('language:private','en');
 const approvedPrompt = buildPrompt({...other, origin: JSON.stringify({...chat, locale:'en', ownerApproved: true}), approved: new Date().toISOString(), attempts: 0, prompt: 'follow up'}, '');
 assert.doesNotMatch(approvedPrompt, /Other warm sessions in this chat/);
 setSetting('language:private',null);
 freshenColdSession(t);
 assert.equal(t.session_key, 'daily');
 extensions.push({cacheTtlMs: ctx => ctx.harness === 'demo' ? 10 * minute : null});
 assert.equal(warmSessions(other, chat).length, 0);
 assert.equal(sessionKeyFor('private', chat, 'fallback'), base + '-g1');
 freshenColdSession(t);
 assert.equal(t.session_key, 'daily-r1');
});

test('idle maintenance advances for short-lived caches and skips expired conversations', () => quiescent(async () => {
 const expired = seed('expired', 'expired', 19);
 assert.equal(await distill('expired', 'private', expired), false);
 seed('active', 'active', 17);
 await idleCompaction();
 const jobs = db.prepare("SELECT session_key FROM tasks WHERE mode='distill'").all();
 assert.deepEqual(jobs.map(t => t.session_key), ['active']);
 db.prepare("UPDATE tasks SET status='complete' WHERE mode='distill'").run();
}));

test('distill follows a warm profile and falls back to a digest when the profile excludes background work', () => quiescent(async () => {
 const provider = {id: 'pool', endpoint: 'https://example.org', protocol: 'openai'};
 saveCredential('private', 'execution:pool', {apiKey: 'fixture', endpoint: provider.endpoint, protocol: provider.protocol});
 for (const allowed of [true, false]) {
  const key = allowed ? 'resume' : 'digest';
  const p = {id: 'long', harness: 'demo', provider: 'pool', model: 'model', cacheTtlMs: 90 * minute};
  if (!allowed) p.roles = ['work'];
  setSetting('executionConfig', {providers: [provider], profiles: [p]});
  const ts = seed(key, key, 70);
  db.prepare("UPDATE tasks SET execution_profile='long', execution_provider='pool' WHERE id=?").run(key);
  assert.equal(await distill(key, 'private', ts), true);
  const job = db.prepare("SELECT * FROM tasks WHERE mode='distill' AND status='queued'").get();
  const origin = JSON.parse(job.origin);
  assert.equal(origin.resumeProfile, allowed ? 'long' : undefined);
  assert.equal(job.session_key === key, allowed);
  assert.equal(!!origin.distillLite, !allowed);
  db.prepare("UPDATE tasks SET status='complete' WHERE id=?").run(job.id);
 }
}));

test('a pinned CLI test never substitutes another harness before or after launch', async t=>{
 const {pickHarness,handleFailure}=await import('../core/harness.ts');
 let available=false;
 const target={id:'target',ready:()=>({ok:available}),refused:()=>true};
 harnesses.set(target.id,target);
 t.after(()=>harnesses.delete(target.id));
 const origin={cli:true,test:true,executor:'target'};
 const task={id:'probe',executor:'target',space_id:'private',mode:'work',origin:JSON.stringify(origin)};
 const blocked=pickHarness(task,'work');
 assert.equal(blocked.id,'target');
 assert.ok(blocked.problem && !blocked.retryAt);
 assert.equal(pickHarness({...task,origin:JSON.stringify({...origin,test:false})},'work').id,'demo');
 available=true;
 assert.deepEqual(pickHarness(task,'work'),{id:'target'});
 assert.equal(handleFailure(task,'refused',''),null);
});
