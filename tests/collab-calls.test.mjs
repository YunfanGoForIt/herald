import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import fastify from 'fastify';

const root = mkdtempSync(join(tmpdir(), 'herald-collab-calls-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Herald'}, owner: {name: 'Owner'}, mode: 'team'});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {db, now} = await import('../core/store.ts');
const {actorForUserId} = await import('../core/auth/actor.ts');
const {defineExtension} = await import('../core/sdk.ts');
const {extensions} = await import('../core/extensions.ts');
const {languageHooks} = await import('../core/api/languages.ts');
const {collabRoutes} = await import('../core/api/collab.ts');
const {registerChat} = await import('../core/conversation/chats.ts');
const {collabState, dismissCollabCall, pendingCollabCount} = await import('../core/conversation/collab.ts');
const {receive} = await import('../core/conversation/inbound/routing.ts');

const app = fastify();
languageHooks(app);
app.addHook('onRequest', async req => {
 if (req.url.startsWith('/api/')) req.actor = actorForUserId(String(req.headers['x-test-user'] || ''));
});
collabRoutes(app);

after(async () => {
 await app.close();
 try { db.close(); } catch {}
 rmSync(root, {recursive: true, force: true});
});

test('owner slash commands and backfilled mentions are marked handled so they never stick as unclaimed', async () => {
 registerChat('app1', 'private', 'oc_dm', {name: 'DM', kind: 'p2p', member: 1});
 registerChat('app1', 'iflink', 'oc_bf', {name: 'Backfill', kind: 'group', member: 1});
 const channel = {id: 'feishu', label: 'Feishu', appName: 'Feishu', deliver: async () => ({}), cards: []};

 await receive(channel, 'private', {appId: 'app1', ownerId: 'u_owner'}, {
  messageId: 'm_cmd_1', chatId: 'oc_dm', senderId: 'u_owner', senderName: 'Owner', senderType: 'user',
  text: '/status', mentions: [], replyTo: null, threadId: null, created: now(), isPrivate: true, source: 'event',
 }, {self: 'bot_1'});
 const cmdRow = db.prepare('SELECT addressed,task_id,handled FROM chat_messages WHERE message_id=?').get('m_cmd_1');
 assert.equal(cmdRow.addressed, 1);
 assert.equal(cmdRow.task_id, null);
 assert.equal(cmdRow.handled, 'replied');

 await receive(channel, 'iflink', {appId: 'app1', ownerId: 'u_owner'}, {
  messageId: 'm_bf_1', chatId: 'oc_bf', senderId: 'u_peer', senderName: 'Peer', senderType: 'user',
  text: '@Herald old mention', mentions: ['bot_1'], replyTo: null, threadId: null, created: now(), isPrivate: false, source: 'poll', backfill: true,
 }, {self: 'bot_1'});
 const bfRow = db.prepare('SELECT addressed,task_id,handled FROM chat_messages WHERE message_id=?').get('m_bf_1');
 assert.equal(bfRow.addressed, 1);
 assert.equal(bfRow.task_id, null);
 assert.equal(bfRow.handled, 'ignored');
});

test('POST /api/collab/calls/:id/dismiss enforces RBAC, private-chat scope, localized error codes, and syncs pendingCollabCount', async () => {
 const ts = now();
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('iflink','IFLink','company',?)").run(ts);
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('other','Other','company',?)").run(ts);
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('member1','Member','member',?,?)").run(ts, ts);
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('admin_part','PartialAdmin','admin',?,?)").run(ts, ts);
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('admin_all','FullAdmin','admin',?,?)").run(ts, ts);
 db.prepare("INSERT OR IGNORE INTO space_members VALUES('iflink','admin_part','admin',?)").run(ts);
 for (const s of ['private', 'shared', 'iflink', 'other']) {
  db.prepare("INSERT OR IGNORE INTO space_members VALUES(?,'admin_all','admin',?)").run(s, ts);
 }

 registerChat('app1', 'iflink', 'oc_grp', {name: 'Group', kind: 'group', member: 1});
 registerChat('app1', 'private', 'oc_p2p', {name: 'DM', kind: 'p2p', member: 1});
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit)
  VALUES('c_grp','iflink','app1','oc_grp','mg1','u1','Alice','user','@bot hi','[]',?,'event',1,0,0)`).run(ts);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit)
  VALUES('c_p2p','private','app1','oc_p2p','mp1','u_owner','Owner','user','hi','[]',?,'event',1,0,0)`).run(ts);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit)
  VALUES('c_orphan','iflink','app1','oc_deleted_chat','mo1','u1','Alice','user','@bot orphan','[]',?,'event',1,0,0)`).run(ts);
 db.prepare(`INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,mentions,created,source,addressed,for_owner,implicit,task_id)
  VALUES('c_claimed','iflink','app1','oc_grp','mg2','u1','Alice','user','@bot work','[]',?,'event',1,0,0,'t_123')`).run(ts);

 // pendingCollabCount hides p2p calls from non-owner admins
 assert.equal(pendingCollabCount(false), 1);
 assert.equal(pendingCollabCount(true), 3);

 const call = (user, id, lang = 'en') => app.inject({
  method: 'POST',
  url: `/api/collab/calls/${id}/dismiss`,
  headers: {'x-test-user': user, 'accept-language': lang},
 });

 // Member -> 403
 assert.equal((await call('member1', 'c_grp')).statusCode, 403);
 // Restricted admin (extension denies one space) -> 403 COLLAB_ADMIN_REQUIRED (both locales)
 const restrictExt = defineExtension({
  name: 'test-restrict-space',
  authorize: (actor, action, ctx) => !(actor.userId === 'admin_part' && action === 'space.read' && ctx?.spaceId === 'other'),
 });
 extensions.push(restrictExt);
 try {
  const partEn = await call('admin_part', 'c_grp', 'en');
  assert.equal(partEn.statusCode, 403);
  assert.equal(partEn.json().code, 'COLLAB_ADMIN_REQUIRED');
  const partZh = await call('admin_part', 'c_grp', 'zh-CN');
  assert.equal(partZh.statusCode, 403);
  assert.equal(partZh.json().code, 'COLLAB_ADMIN_REQUIRED');
 } finally {
  extensions.pop();
 }

 // Full admin cannot dismiss p2p or orphaned-chat call -> 404 COLLAB_CALL_NOT_FOUND (both locales)
 const p2pAdminEn = await call('admin_all', 'c_p2p', 'en');
 assert.equal(p2pAdminEn.statusCode, 404);
 assert.equal(p2pAdminEn.json().code, 'COLLAB_CALL_NOT_FOUND');
 assert.equal(p2pAdminEn.json().error, 'Pending mention was not found.');
 const p2pAdminZh = await call('admin_all', 'c_p2p', 'zh-CN');
 assert.equal(p2pAdminZh.statusCode, 404);
 assert.equal(p2pAdminZh.json().code, 'COLLAB_CALL_NOT_FOUND');
 assert.equal((await call('admin_all', 'c_orphan', 'en')).statusCode, 404);

 // Claimed call -> 404
 assert.equal((await call('owner', 'c_claimed', 'en')).statusCode, 404);

 // Full admin dismisses group call -> 200, repeat -> 404
 assert.equal((await call('admin_all', 'c_grp', 'en')).statusCode, 200);
 assert.equal((await call('admin_all', 'c_grp', 'en')).statusCode, 404);
 assert.equal(pendingCollabCount(false), 0);

 // Owner dismisses p2p call -> 200
 assert.equal((await call('owner', 'c_p2p', 'en')).statusCode, 200);
 assert.equal(dismissCollabCall('c_p2p', true), false);

 const state = collabState(true);
 assert.equal(state.calls.find(c => c.id === 'c_grp').handled, 'dismissed');
 assert.equal(state.calls.find(c => c.id === 'c_p2p').handled, 'dismissed');
});
