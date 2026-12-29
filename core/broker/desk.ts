// The owner's desk in chat: everything the dashboard lets him do with tasks, done by talking to Herald.
// Callers have already checked that the owner himself started this task (ownerSpoke).
// Inbox helpers live in ./inbox.ts and the settings registry lives in ./desk-settings.ts; both are re-exported here.
import {randomBytes} from 'node:crypto';
import {db, event, hash, now, getSetting} from '../store.ts';
import {decide, enqueue} from '../conversation/collab.ts';
import {kick, stopTask, taskCreate} from '../tasks/scheduler.ts';
import {setCliAccountStatus} from '../tasks/cli-account.ts';
import {harnessOf, harnessOrder, harnessView, mainHarness, setHarnessOrder, findHarness, routes, addRoute, removeRoute} from '../harness.ts';
import {pendingApprovals, decideApproval} from '../access/approvals.ts';
import {grantAction} from '../access/grants.ts';
import {ownerOverview} from '../access/index.ts';
import {ownerConfig} from './context.ts';
import {findCliAccount} from '../access/who.ts';
import {longWakeStatus} from '../tasks/longwake.ts';
import {AGENT, CLI_KEY_PREFIX, OWNER, profile} from '../profile.mjs';
import {CORE_FRIEND_OPS, friendFields, friendOpList, friendOpOf} from '../extensions.ts';
import {extensionAction} from './install.ts';
import {secretAction} from './secrets.ts';
import {mcpAction} from './mcp.ts';
import {selfCodeAction} from './self-code.ts';
import {answerQuestion, changedBy, ownerInbox} from './inbox.ts';
import {settingsAction} from './desk-settings.ts';

export {ownerInbox, ownerInboxFor, ownerInboxVia, announceQuestion, announceRequest, startGranted, sweepRequests, answerQuestion, changedBy} from './inbox.ts';
export {SETTINGS, settingsAction, type Setting} from './desk-settings.ts';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const origin = (t: any) => { try { return JSON.parse(t?.origin || '{}'); } catch { return {}; } };
const short = (s: any, n: number) => {
 const t = String(s ?? '').replace(/\s+/g, ' ').trim();
 return t.length > n ? t.slice(0, n) + '…' : t;
};

const findTask = (id: string, statuses: string[]) => {
 if (String(id || '').length < 6) throw fail('任务 id 至少 6 位前缀');
 const placeholders = statuses.map(() => '?').join(',');
 const rows = db.prepare(`SELECT * FROM tasks WHERE id LIKE ? AND status IN (${placeholders})`).all(id + '%', ...statuses) as any[];
 if (!rows.length) throw fail('没有处于可操作状态的这个任务', 404);
 if (rows.length > 1) throw fail('前缀对应多个任务，请多给几位', 409);
 return rows[0];
};

// Same transitions as the dashboard buttons.
const OPS: Record<string, string[]> = {
 approve: ['awaiting_approval', 'paused', 'blocked'], reject: ['awaiting_approval'],
 pause: ['queued', 'scheduled', 'running', 'blocked'],
 cancel: ['queued', 'scheduled', 'running', 'blocked', 'awaiting_approval', 'paused'],
 resume: ['blocked', 'paused'],
};

const PENDING_LIST_LIMIT = 40;
const OPEN_QUESTIONS_SQL = 'SELECT q.id,q.body,q.created,t.title,t.space_id FROM questions q LEFT JOIN tasks t ON t.id=q.task_id WHERE q.answer IS NULL ORDER BY q.created';
const PENDING_HINT = '单项操作（如合并 PR）：action=op id approve=true|false；批准/拒绝请求：action=task op=approve|reject id；暂停/取消/继续：op=pause|cancel|resume；回答问题：action=answer id answer；成员命令行账号：action=friend op=approve|revoke id。时间是 UTC';
const WAKES_HOW = '30 分钟以后的唤醒由 Cryochamber（长期唤醒舱）负责，更近的由内置调度器负责；舱没按时叫醒的，内置调度器 10 分钟后补上';
const EXECUTOR_NOTE = '已经开始的任务（包括定时唤醒、暂停后继续的）留在原来的执行器，保持会话连贯；新任务用顺序里第一个可用的执行器，它不可用时依次由后面的接手';
const RECENT_EXECUTOR_MS = 7 * 86400e3;

// Who a waiting request came from: a CLI member, the sender, or the surface it came in on.
function requester(t: any) {
 const x = origin(t);
 return x.cliName ? `成员 ${x.cliName}` : x.senderName || (x.platform === 'dashboard' ? '看板' : x.platform || '');
}

function tasksIn(statusList: string) {
 const sql = `SELECT id,space_id,title,prompt,error,origin,created,updated FROM tasks WHERE status IN (${statusList}) ORDER BY created DESC LIMIT ${PENDING_LIST_LIMIT}`;
 return db.prepare(sql).all() as any[];
}

// Everything waiting on the owner: approvals, stuck tasks, open questions, friend sign-ups, single operations.
function pendingList() {
 return {
  approvals: tasksIn("'awaiting_approval'").map(t => ({
   id: t.id.slice(0, 8), space: t.space_id, from: requester(t), title: t.title, request: short(t.prompt, 400), created: t.created,
  })),
  stuck: tasksIn("'blocked','paused'").map(t => ({
   id: t.id.slice(0, 8), space: t.space_id, title: t.title, error: short(t.error, 300), updated: t.updated,
  })),
  questions: (db.prepare(OPEN_QUESTIONS_SQL).all() as any[])
   .map(q => ({id: q.id.slice(0, 8), space: q.space_id, task: q.title, question: short(q.body, 600), created: q.created})),
  friends: db.prepare("SELECT id,name,created FROM cli_users WHERE status='pending' ORDER BY created").all(),
  operations: pendingApprovals().map(a => ({id: a.id, tool: a.tool, what: short(a.summary, 400), task: a.title, created: a.created})),
  hint: PENDING_HINT,
 };
}

async function taskAction(b: any) {
 const op = String(b.op || '');
 if (!Object.hasOwn(OPS, op)) throw fail('op 只能是 approve / reject / pause / cancel / resume');
 const t = findTask(String(b.id || b.taskId || ''), OPS[op]);
 if (op === 'approve' || op === 'reject') decide(t, op === 'approve');
 else if (op === 'pause' || op === 'cancel') {
  db.prepare('UPDATE tasks SET status=?,updated=? WHERE id=?').run(op === 'pause' ? 'paused' : 'cancelled', now(), t.id);
  await stopTask(t.id);
  event('task', op === 'pause' ? '本人在对话里暂停了任务' : '本人在对话里取消了任务', t.space_id, t.id);
 } else {
  if (!t.approved) throw fail('任务需要本人先批准', 409);
  db.prepare("UPDATE tasks SET status='queued',error='',updated=? WHERE id=?").run(now(), t.id);
  event('task', '本人在对话里让任务继续', t.space_id, t.id);
  kick();
 }
 return {ok: true, task: t.id.slice(0, 8), title: t.title, op};
}

const MAX_FRIEND_DAILY = 500;
const FRIEND_COLUMNS = ['id', 'name', 'role', 'status', 'daily', 'note', 'created'];
/** Friends with the core columns and the ones extensions add (friendFields). */
const friendsSql = () => `SELECT ${[...FRIEND_COLUMNS, ...friendFields()].join(',')} FROM cli_users WHERE role!='owner' ORDER BY created`;

async function friendAction(w: any, b: any) {
 const op = String(b.op || 'list');
 if (op === 'list') return db.prepare(friendsSql()).all();
 if (op === 'issue') return issueFriendKey(w, b);
 const u = findCliAccount(String(b.id || ''));
 if (u.role === 'owner') throw fail('请选择成员账号（用 op=list 看 id）', 400);
 if (op === 'approve' || op === 'revoke') {
  await setCliAccountStatus(u.id, op === 'approve' ? 'active' : 'revoked');
  event('auth', `本人在对话里${op === 'approve' ? '批准' : '停用'}了命令行用户 ${u.name}（${u.id}）`);
  return {
   ok: true, id: u.id, name: u.name, status: op === 'approve' ? 'active' : 'revoked',
   next: op === 'approve' ? '对方再运行一次 herald login 即可' : undefined,
  };
 }
 if (op === 'role') {
  const r = String(b.role || '');
  if (!['friend', 'visitor'].includes(r)) throw fail('role 只能是 friend（成员：大部分功能）或 visitor（访客：只能提问）');
  db.prepare('UPDATE cli_users SET role=? WHERE id=?').run(r, u.id);
  event('auth', `本人在对话里把 ${u.name} 设为 ${r}`);
  return {ok: true, id: u.id, name: u.name, role: r};
 }
 if (op === 'daily') {
  const n = Math.max(1, Math.min(MAX_FRIEND_DAILY, Math.floor(Number(b.daily)) || 0));
  if (!n) throw fail('daily 要是 1–500');
  db.prepare('UPDATE cli_users SET daily=? WHERE id=?').run(n, u.id);
  event('auth', `${changedBy(w)}在对话里把 ${u.name} 的每日请求数设为 ${n}`);
  return {ok: true, id: u.id, daily: n};
 }
 if (op === 'rename') {
  const name = String(b.name || '').trim().slice(0, 40);
  if (!name) throw fail('name 不能为空');
  db.prepare('UPDATE cli_users SET name=? WHERE id=?').run(name, u.id);
  event('auth', `${changedBy(w)}在对话里把命令行用户 ${u.name} 改名为 ${name}`);
  return {ok: true, id: u.id, name};
 }
 // The same person on chat (cli_links): sender = their open id there, platform and app default to this conversation's.
 if (op === 'link') {
  const o = JSON.parse(w.task.origin || '{}');
  const platform = String(b.platform || o.platform || ''), app = String(b.app || o.appId || ''), sender = String(b.sender || '');
  if (!platform || !app || !sender) throw fail('link 需要 sender（对方在聊天里的 open_id），以及 platform、app（默认本聊天所在应用）');
  db.prepare('INSERT INTO cli_links(platform,app_id,sender_id,user_id,created) VALUES(?,?,?,?,?) ON CONFLICT(platform,app_id,sender_id) DO UPDATE SET user_id=excluded.user_id').run(platform, app, sender, u.id, now());
  event('auth', `${changedBy(w)}在对话里把 ${platform} 用户 ${sender} 绑定为命令行用户 ${u.name}`);
  return {ok: true, id: u.id, name: u.name, linked: {platform, app, sender}};
 }
 const extra = friendOpOf(op);
 if (extra) return extra.run(w, b, u);
 throw fail(`op 只能是 ${[...CORE_FRIEND_OPS, ...friendOpList().map(o => o.name)].join(' / ')}`);
}

/** Issue a new CLI key for an existing friend/visitor or create a new active account and DM the raw key to the owner.
 *  The key itself never enters model context, logs, events or group chats. */
function issueFriendKey(w: any, b: any) {
 const to = ownerInbox(ownerConfig(origin(w.task)));
 if (!to) throw fail(`没有找到可私信${OWNER}的机器人入口，无法安全发送新密钥`, 409);
 const selector = String(b.id || '').trim();
 const rawName = String(b.name || '').trim().slice(0, 60);
 let u: any = null;
 let created = false;
 if (selector) {
  u = findCliAccount(selector);
 } else if (rawName) {
  const hits = db.prepare('SELECT * FROM cli_users WHERE name=? LIMIT 2').all(rawName) as any[];
  if (hits.length > 1) throw fail(`有多个叫「${rawName}」的账号，请改用 id 指定`, 409);
  u = hits[0] || null;
 } else {
  throw fail('issue 需要 id（已有账号）或 name（新同学名字，或已有账号名）');
 }
 if (!u) {
  const role = b.role === undefined ? 'friend' : String(b.role);
  if (!['friend', 'visitor'].includes(role)) throw fail('role 只能是 friend（成员）或 visitor（访客）');
  const dailyDefault = role === 'visitor' ? 20 : 100;
  const daily = b.daily !== undefined ? Math.max(1, Math.min(MAX_FRIEND_DAILY, Math.floor(Number(b.daily)) || dailyDefault)) : dailyDefault;
  const note = String(b.note || '').slice(0, 200);
  const id = 'u' + randomBytes(4).toString('hex');
  db.prepare("INSERT INTO cli_users(id,name,role,status,daily,note,created) VALUES(?,?,?,'active',?,?,?)")
   .run(id, rawName, role, daily, note, now());
  u = db.prepare('SELECT * FROM cli_users WHERE id=?').get(id);
  created = true;
 }
 if (u.role === 'owner') throw fail('不能用 friend op=issue 给本人签发密钥', 400);
 if (u.status !== 'active') throw fail(`账号 ${u.name} 当前状态是 ${u.status}，请先 approve 后再发密钥`, 409);
 const label = String(b.label || 'issued').trim().slice(0, 60) || 'issued';
 const key = CLI_KEY_PREFIX + randomBytes(24).toString('base64url');
 const prefix = key.slice(CLI_KEY_PREFIX.length, CLI_KEY_PREFIX.length + 8);
 db.prepare('INSERT INTO cli_keys(hash,user_id,label,prefix,created,last_used) VALUES(?,?,?,?,?,NULL)')
  .run(hash(key), u.id, label, prefix, now());
 const url = String(getSetting('publicUrl', profile.publicUrl || '')).replace(/\/+$/, '');
 const dm = [
  `${AGENT}：已为${created ? '新' : ''}命令行账号「${u.name}」（${u.id}，${u.role === 'visitor' ? '访客' : '成员'}，每天 ${u.daily} 次）签发新密钥：`,
  '',
  `Key: \`${key}\``,
  ...(url ? [`安装地址：${url}/cli`] : []),
  `（标签：${label}；前 8 位：${prefix}。为防泄漏，密钥只私信发给你，未进入对话上下文。）`,
 ].join('\n');
 enqueue(to, dm, {taskId: w.task_id, kind: 'notice'});
 event('auth', `${changedBy(w)}在对话里为 ${u.name}（${u.id}）签发了命令行新密钥（${prefix}…${created ? '，新建账号' : ''}）`);
 return {ok: true, id: u.id, name: u.name, role: u.role, daily: u.daily, created, keyPrefix: prefix, label, sentTo: 'owner_dm', note: `密钥已直接私信发给${OWNER}，未放进回复上下文`};
}

// A harness the owner names must exist and be ready to run tasks.
function readyHarness(id: string) {
 const h = harnessOf(id);
 if (!h) throw fail(`没有这个执行器：${id}（可选 ${harnessOrder().join(' / ')}）`);
 if (!h.ready().ok) throw fail(`${h.label} 还不能用：${h.ready().reason || '未配置'}`, 409);
 return id;
}

// The owner's choice of harness for one piece of work: `use` with `task` pins one task ('this' = the current request,
// handed over as a fresh task on that harness; another id takes effect at its next run), with `route` it becomes a
// standing assignment for a matter (chat / topic / words), `unroute` removes one.
const PINNABLE = ['queued', 'scheduled', 'running', 'paused', 'blocked', 'awaiting_approval'];
async function assignAction(w: any, b: any) {
 if (b.unroute !== undefined) {
  removeRoute(String(b.unroute));
  event('config', `${changedBy(w)}删除了执行器路由 ${b.unroute}`);
  return {ok: true, routes: routes()};
 }
 const use = findHarness(String(b.use || ''));
 if (!use) throw fail(`没有这个执行器：${b.use}（可选 ${harnessOrder().join(' / ')}）`);
 const label = harnessOf(use)!.label, o = origin(w.task);
 if (b.route) {
  const r = typeof b.route === 'object' ? b.route : {name: String(b.route)};
  const words = Array.isArray(r.words) ? r.words : r.words ? String(r.words).split(/[,，、\s]+/) : [];
  const route = addRoute({name: String(r.name || ''), use, words, source: r.source ? String(r.source) : undefined,
   chat: r.chat === 'this' ? o.chatId : r.chat ? String(r.chat) : undefined,
   thread: r.thread === 'this' ? o.threadId : r.thread ? String(r.thread) : undefined,
   roles: Array.isArray(r.roles) ? r.roles.map(String) as any : r.roles ? String(r.roles).split(/[,，、\s]+/).filter(Boolean) as any : undefined});
  event('config', `${changedBy(w)}设定：「${route.name}」的任务以后交给 ${label}`);
  return {ok: true, route, routes: routes(), note: `新任务和这件事已有任务的下一轮起都由 ${label} 执行；${label} 不可用时仍由后面的执行器临时接手`};
 }
 const id = String(b.task || '');
 if (id === 'this' || (id.length >= 6 && w.task.id.startsWith(id))) {
  if (w.task.executor === use) return {ok: true, note: `这一轮已经是 ${label} 在执行，直接做就行`};
  const t = w.task, next = await taskCreate(t.space_id, t.title, `【${OWNER}指定由 ${label} 执行这条，执行者就是你，照请求做完并回复】\n\n` + t.prompt,
   t.mode, {...o, executor: use}, true, t.session_key || null);
  db.prepare("UPDATE tasks SET origin=json_set(origin,'$.handedTo',?) WHERE id=?").run(next, t.id);
  event('progress', `本人指定由 ${label} 执行，已转交（新任务 ${next.slice(0, 8)}）`, t.space_id, t.id);
  kick();
  return {ok: true, handedTo: next.slice(0, 8), note: `已转交给 ${label}，它会接着完成并回复。你这一轮不要再做这件事，也不要回复对方：最终答复只写「[静默]」`};
 }
 const t = findTask(id, PINNABLE);
 db.prepare("UPDATE tasks SET origin=json_set(origin,'$.executor',?),updated=? WHERE id=?").run(use, now(), t.id);
 event('progress', `本人指定这个任务由 ${label} 执行`, t.space_id, t.id);
 kick();
 return {ok: true, task: t.id.slice(0, 8), title: t.title,
  note: t.status === 'running' ? `正在 ${harnessOf(t.executor)?.label || t.executor} 上跑的这一轮不打断，下一轮（唤醒、继续）起由 ${label} 执行` : `下一轮起由 ${label} 执行`};
}

// Who runs tasks: the first ready harness in the order runs new tasks, the next ones take over in turn (usage limit,
// model-service failure, safeguard refusal). main moves one to the front, fallback puts one right after it, order sets all.
function executorAction(w: any, b: any) {
 if (Array.isArray(b.order)) {
  setHarnessOrder(b.order.map(String));
  event('config', `${changedBy(w)}在对话里把执行器顺序设为 ${harnessOrder().join(' → ')}`);
 }
 if (b.main !== undefined) {
  const m = readyHarness(String(b.main));
  setHarnessOrder([m, ...harnessOrder().filter(x => x !== m)]);
  event('config', `${changedBy(w)}在对话里把主执行器切换为 ${m}（新任务生效；已开始的任务留在原执行器）`);
 }
 if (b.fallback !== undefined) {
  const f = readyHarness(String(b.fallback)), rest = harnessOrder().filter(x => x !== f);
  const m = rest.find(x => x === mainHarness()) || rest[0];
  setHarnessOrder([m, f, ...rest.filter(x => x !== m)]);
  event('config', `${changedBy(w)}在对话里把接手执行器设为 ${f}`);
 }
 return {
  main: mainHarness(), order: harnessOrder(), routes: routes(), note: EXECUTOR_NOTE,
  harnesses: harnessView().map(h => ({
   id: h.id, label: h.label, ready: h.ready, reason: h.reason, down: h.down, limitedUntil: h.limitedUntil, models: h.models, ...h.status,
  })),
  recent7d: db.prepare("SELECT executor,COUNT(*) n FROM tasks WHERE created>=? GROUP BY executor")
   .all(new Date(Date.now() - RECENT_EXECUTOR_MS).toISOString()),
 };
}

export async function ownerDesk(w: any, b: any) {
 if (b.action === 'pending') {
  // Lists span every company and friend: only in his own seat (core/access ownerSeat: his DM, not a colleague's), the
  // dashboard or his CLI.
  if (!ownerOverview(w.task)) throw fail('待办清单涉及各公司和成员的请求，只在本人私聊或本人在主工作区群里问时列出', 403);
  return pendingList();
 }
 if (b.action === 'task') return await taskAction(b);
 if (b.action === 'answer') {
  const answer = String(b.answer || '').trim();
  if (!answer) throw fail('answer 为空');
  const q = answerQuestion(String(b.id || ''), answer);
  return {ok: true, question: q.id.slice(0, 8)};
 }
 if (b.action === 'friend') return friendAction(w, b);
 if (b.action === 'op') {
  // One sensitive operation a task asked to do (GitHub merge, commit to a default branch…): the owner's yes or no.
  if (!b.id) return {pending: pendingApprovals().map(a => ({id: a.id, tool: a.tool, what: a.summary, task: a.title, created: a.created}))};
  // A model never approves its own operation, and an extension install is approved only by the owner's own reply in chat
  // (inbound.ts): the gate would otherwise be a call the requesting task can make itself.
  const row: any = db.prepare('SELECT task_id,tool FROM op_approvals WHERE id=?').get(String(b.id).trim().toLowerCase());
  const yes = b.approve !== false && b.approve !== 'false';
  if (row && yes && (row.task_id === w.task.id || row.tool === 'extension.install' || row.tool === 'self_code.deploy')) {
   throw fail(`这项操作要${OWNER}本人直接回复「批准 ${String(b.id)}」，不能由任务代批`, 403);
  }
  return decideApproval(String(b.id), b.approve !== false && b.approve !== 'false', b.note);
 }
 if (b.action === 'grant') return grantAction(w.task, b);
 if (b.action === 'settings') return settingsAction(w, b, changedBy(w));
 if (b.action === 'wakes') return {...longWakeStatus(), how: WAKES_HOW};
 if (b.action === 'secret') return await secretAction(w, b);
 if (b.action === 'mcp') return await mcpAction(w, b);
 if (b.action === 'extension') return await extensionAction(w, b);
 if (b.action === 'self_code') return await selfCodeAction(w, b);
 if (b.action === 'executor') return b.use !== undefined || b.unroute !== undefined ? await assignAction(w, b) : executorAction(w, b);
 throw fail('未知操作');
}
