import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'herald-dl-fallback-'));
writeFileSync(join(dir, 'master.key'), Buffer.alloc(32, 7));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'master.key');
process.env.NODE_ENV = 'test';

const {db, now, saveCredential} = await import('../core/store.ts');
const {registerChat} = await import('../core/conversation/collab.ts');
const {
 canFallbackResourceDownloadToBot,
 isUserScopeDownloadError,
 parseResourceDownloadMessageId,
} = await import('../channels/feishu/tool.ts');

test.after(() => {
 rmSync(dir, {recursive: true, force: true});
});

test('parseResourceDownloadMessageId rejects flag smuggling, duplicates, -- terminator, and unknown flags', () => {
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_123', '--file-key', 'file_1', '--type', 'file']),
  'om_123',
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id=om_456', '--file-key=file_1']),
  'om_456',
 );
 // Repeated --message-id (last-flag-wins smuggling) MUST be rejected
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--message-id', 'om_dm']),
  null,
 );
 // Terminator or unknown flag MUST be rejected
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--', '--message-id', 'om_dm']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--extra', '1']),
  null,
 );
 // Wrong command MUST be rejected
 assert.equal(
  parseResourceDownloadMessageId(['im', '+chat-messages-list', '--message-id', 'om_grp']),
  null,
 );
});

test('isUserScopeDownloadError triggers only on missing user scope / permission / auth errors', () => {
 assert.equal(isUserScopeDownloadError({ok: true}), false);
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 99991672, message: 'missing_scope im:message.group_msg:get_as_user'}}), true);
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'user_access_token unauthorized'}), true);
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 230011, message: 'message not found'}}), false);
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'ETIMEDOUT'}), false);
});

test('canFallbackResourceDownloadToBot enforces same-chat, active member=1, space isolation, and ownerPrivateSeat', () => {
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('s1','s1','company',?)").run(now());
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('s2','s2','company',?)").run(now());
 saveCredential('s1', 'feishu', {appId: 'cli_app1', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_p2p1'});

 registerChat('cli_app1', 's1', 'oc_grp1', {name: 'Group 1', kind: 'group', member: 1});
 registerChat('cli_app1', 's1', 'oc_grp2', {name: 'Group 2', kind: 'group', member: 1});
 registerChat('cli_app1', 's1', 'oc_old', {name: 'Kicked Group', kind: 'group', member: 0});
 registerChat('cli_app1', 's1', 'oc_p2p1', {name: '', kind: 'p2p', member: 0});

 const ins = db.prepare("INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,created,source) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
 ins.run('m1', 's1', 'cli_app1', 'oc_grp1', 'om_grp1_msg', 'u1', 'Alice', 'user', '[文件 a.zip file_v3_1]', now(), 'event');
 ins.run('m2', 's1', 'cli_app1', 'oc_grp2', 'om_grp2_msg', 'u2', 'Bob', 'user', '[文件 b.zip file_v3_2]', now(), 'event');
 ins.run('m3', 's1', 'cli_app1', 'oc_old', 'om_old_msg', 'u1', 'Alice', 'user', '[文件 old.zip file_v3_3]', now(), 'event');
 ins.run('m4', 's1', 'cli_app1', 'oc_p2p1', 'om_p2p_msg', 'u_owner', 'Owner', 'user', '[文件 secret.pdf file_v3_4]', now(), 'event');

 const dl = (mid) => ['im', '+messages-resources-download', '--message-id', mid, '--file-key', 'file_v3_1', '--type', 'file'];

 // 1. Non-owner in oc_grp1: allowed ONLY for oc_grp1 (member=1, same space)
 const memberGrp1 = {space_id: 's1', task: {space_id: 's1', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: false, senderId: 'u1', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', memberGrp1, 's1'), true);
 // Blocked: cross-group (oc_grp2)
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp2_msg'), 'cli_app1', memberGrp1, 's1'), false);
 // Blocked: historical kicked group (member=0)
 assert.equal(canFallbackResourceDownloadToBot(dl('om_old_msg'), 'cli_app1', memberGrp1, 's1'), false);
 // Blocked: owner 1:1 DM
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_msg'), 'cli_app1', memberGrp1, 's1'), false);
 // Blocked: larkBorrow cross-space (task in s2 borrowing s1)
 const borrowed = {space_id: 's2', task: {space_id: 's2', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 's2', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: false, senderId: 'u1', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', borrowed, 's1'), false);

 // 2. Owner in a GROUP chat: allowed for same group, BLOCKED for owner's 1:1 DM (prevents prompt-injected group run pulling DM files)
 const ownerInGroup = {space_id: 's1', task: {space_id: 's1', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: true, senderId: 'u_owner', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', ownerInGroup, 's1'), true);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_msg'), 'cli_app1', ownerInGroup, 's1'), false);

 // 3. Overheard task with isOwner=true: NOT ownerPrivateSeat, blocked for DM
 const overheard = {space_id: 's1', task: {space_id: 's1', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: true, implicit: true, senderId: 'u_owner', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_msg'), 'cli_app1', overheard, 's1'), false);

 // 4. Owner in 1:1 dashboard / private seat: allowed for DM
 const ownerDashboard = {space_id: 'private', task: {space_id: 'private', mode: 'work', origin: JSON.stringify({platform: 'dashboard', isOwner: true})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_msg'), 'cli_app1', ownerDashboard, 's1'), true);
});
