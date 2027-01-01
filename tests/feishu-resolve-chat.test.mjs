import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'herald-resolve-chat-'));
writeFileSync(join(dir, 'master.key'), Buffer.alloc(32, 7));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'master.key');
process.env.NODE_ENV = 'test';

const {default: Fastify} = await import('fastify');
const {db, hash, now, saveCredential, setSetting} = await import('../core/store.ts');
const {addChannel} = await import('../core/channel.ts');
const {registerChat} = await import('../core/conversation/collab.ts');
const {messagesRoutes} = await import('../core/broker/routes/messages.ts');

test.after(() => {
 rmSync(dir, {recursive: true, force: true});
});

function seedSpace(id) {
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(id, id, now());
}

function seedWorker(spaceId, originObj) {
 const taskId = 'task-' + Math.random().toString(36).slice(2, 10);
 const token = 'tok-' + taskId;
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved) VALUES(?,?,?,?,?,?,?,?,?,?)")
  .run(taskId, spaceId, 't', 'send to group', 'running', 'work', JSON.stringify(originObj), now(), now(), now());
 db.prepare("INSERT INTO worker_tokens(token,task_id,space_id,expires) VALUES(?,?,?,?)").run(hash(token), taskId, spaceId, Date.now() + 3600_000);
 return {taskId, token};
}

test('otherChatTarget resolves uncached group via channel.resolveChat and respects p2p/web boundaries', async () => {
 seedSpace('private');
 seedSpace('alpha');
 seedSpace('beta');
 saveCredential('alpha', 'mockchat', {appId: 'app-alpha', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_dm'});
 saveCredential('beta', 'mockchat', {appId: 'app-beta', appSecret: 'sec', enabled: true, ownerId: 'u_owner'});
 setSetting('supervisor', {spaceId: 'alpha', kind: 'mockchat', appId: 'app-alpha'});

 const resolved = [];
 addChannel({
  id: 'mockchat',
  label: 'MockChat',
  appName: 'MockChat',
  scenes: {primary: true},
  config: {secrets: ['appSecret'], save: 'bot'},
  card: () => ({configured: true}),
  start: () => {},
  deliver: async () => 'm1',
  resolveChat: async (cfg, _space, chatId) => {
   resolved.push(`${cfg.appId}:${chatId}`);
   if (chatId === 'oc_brand_new' && cfg.appId === 'app-alpha') return {member: true, name: 'New Group'};
   if (chatId === 'oc_both') return {member: true, name: 'Shared Group'};
   return {member: false};
  },
 });

 const app = Fastify();
 messagesRoutes(app);

 // 1. Newly joined group (member=0 or absent) is verified via resolveChat and registered as member=1.
 const w1 = seedWorker('private', {platform: 'mockchat', configSpace: 'alpha', appId: 'app-alpha', chatId: 'oc_dm', isPrivate: true, isOwner: true, senderId: 'u_owner'});
 const r1 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_brand_new', text: 'Hello newly joined group!'},
 });
 assert.equal(r1.statusCode, 200, r1.body);
 const row = db.prepare('SELECT member, name FROM chats WHERE app_id=? AND chat_id=?').get('app-alpha', 'oc_brand_new');
 assert.equal(row.member, 1);
 assert.equal(row.name, 'New Group');

 // 2. A chat marked as p2p is never probed or overwritten into a group.
 registerChat('app-alpha', 'alpha', 'oc_private_dm', {kind: 'p2p', member: 0});
 const r2 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_private_dm', text: 'Should not cross into p2p'},
 });
 assert.equal(r2.statusCode, 404);
 assert.equal(db.prepare('SELECT kind FROM chats WHERE app_id=? AND chat_id=?').get('app-alpha', 'oc_private_dm').kind, 'p2p');

 // 3. Web task in beta cannot resolve alpha's group.
 const wBeta = seedWorker('beta', {platform: 'web', isOwner: true, senderId: 'u_owner'});
 const r3 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${wBeta.token}`},
  payload: {chatId: 'oc_brand_new', text: 'Cross-space web attempt'},
 });
 assert.equal(r3.statusCode, 403);

 // 4. Two connections both confirming membership still return 409.
 const r4 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_both', text: 'Ambiguous target'},
 });
 assert.equal(r4.statusCode, 409);

 // 5. Path-injection chatId is never probed via resolveChat.
 const beforeBad = resolved.length;
 const r5 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: '../other/chat?x=1', text: 'Path traversal attempt'},
 });
 assert.equal(r5.statusCode, 404);
 assert.equal(resolved.length, beforeBad);

 // 6. Credential revision TOCTOU during async resolveChat refuses to register or dispatch.
 addChannel({
  id: 'mockchat2',
  label: 'MockChat2',
  appName: 'MockChat2',
  scenes: {primary: true},
  config: {secrets: ['appSecret'], save: 'bot'},
  card: () => ({configured: true}),
  start: () => {},
  deliver: async () => 'm2',
  resolveChat: async () => {
   saveCredential('alpha', 'mockchat2', {appId: 'app-alpha-2', appSecret: 'rotated', enabled: false, ownerId: 'u_owner'});
   return {member: true, name: 'Stale Group'};
  },
 });
 saveCredential('alpha', 'mockchat2', {appId: 'app-alpha-2', appSecret: 'sec', enabled: true, ownerId: 'u_owner'});
 const r6 = await app.inject({
  method: 'POST',
  url: '/send',
  headers: {authorization: `Bearer ${w1.token}`},
  payload: {chatId: 'oc_toctou_chat', text: 'Should reject on rotated cred'},
 });
 assert.equal(r6.statusCode, 404);
 assert.equal(db.prepare('SELECT 1 FROM chats WHERE app_id=? AND chat_id=?').get('app-alpha-2', 'oc_toctou_chat'), undefined);

 await app.close();
});
