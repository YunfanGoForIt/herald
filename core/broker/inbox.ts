import {localeForOrigin, localeForTask, t as tr, translate} from '../i18n/server.ts';
import {answeredOrigin} from '../access/authority.ts';
// Owner inbox routing, question/request announcements, request expiry sweep, and answer handling.
// Split out from core/broker/desk.ts (which re-exports everything here).
import {db, event, now, credential, getSetting, listSpaces} from '../store.ts';
import {enqueue, ownerDestination} from '../conversation/collab.ts';
import {spaceInit} from '../tasks/scheduler.ts';
import {grantRequest} from '../access/grants.ts';
import {isSupervisor} from '../access/index.ts';
import {botChannels, channelOf} from '../channel.ts';
import {ownerConfig} from './context.ts';
import {AGENT} from '../profile.mjs';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const origin = (t: any) => { try { return JSON.parse(t?.origin || '{}'); } catch { return {}; } };
const short = (s: any, n: number) => {
 const t = String(s ?? '').replace(/\s+/g, ' ').trim();
 return t.length > n ? t.slice(0, n) + '…' : t;
};

/** Who changed a value, for the event log: the owner, or the main-company member whose task it is (runtime sets configBy). */
export const changedBy = (w: any) => w?.task?.configBy ? tr("Member {first} ", "成员 {first} ", {first: w.task.configBy}) : tr("Owner", "本人");

/** A company bot that can message the owner directly (Channel.ownerDM), other than the supervisor. */
function companyBot(b?: {space: string, kind: string, config: any} | null) {
 if (!b?.config?.enabled || !b.config.ownerId || b.space === 'private') return null;
 if (isSupervisor(b.space, b.kind, b.config.appId) || !channelOf(b.kind)?.ownerDM) return null;
 return b;
}

/** Where anything for the owner goes. About one company's work (`company`: that company's bot, e.g. ownerConfig(origin)):
 *  that company's own bot, in a direct message — the owner has one account per tenant, and that company's links and
 *  documents only open there. Otherwise, or when that bot can't message him: his private chat with the
 *  main company's (supervisor) bot; failing that, the given bot. */
export function ownerInbox(company?: {space: string, kind: string, config: any} | null) {
 const own = companyBot(company);
 if (own) return ownerDestination(own.space, own.kind, own.config);
 const s = getSetting('supervisor'), c = s && credential(s.spaceId, s.kind);
 if (c?.enabled) return ownerDestination(s.spaceId, s.kind, c);
 return company ? ownerDestination(company.space, company.kind, company.config) : null;
}

/** The owner's inbox for things about one task: its company's bot where it can message him. */
export function ownerInboxFor(task: any) {
 return ownerInbox(task ? ownerConfig(origin(task)) : null);
}

/** The owner's inbox through a named company's bot (send_message via=…): a space id or the scene's name. */
export function ownerInboxVia(via: string) {
 const want = String(via || '').trim();
 if (!want) return null;
 const space = listSpaces().find(s => s.id === want || s.name === want || s.name.includes(want))?.id || want;
 for (const kind of botChannels()) {
  const own = companyBot({space, kind, config: credential(space, kind)});
  if (own) return ownerDestination(own.space, own.kind, own.config);
 }
 const s = getSetting('supervisor');
 if (s?.spaceId === space) return ownerInbox();
 return null;
}

/** A task's blocking question (herald-tool question) also goes to the owner's chat; replying to it answers it. */
export function announceQuestion(task: any, questionId: string, body: any) {
 const to = ownerInboxFor(task);
 const locale = localeForOrigin(to);
 const text = typeof body === 'string' ? body : String(body?.question || body?.text || JSON.stringify(body));
 const instructions = origin(task).test ? translate(locale, "Question {questionId}. You can answer on the task page.", "问题编号 {questionId}，可在任务详情中作答。", {questionId}) : translate(locale, "Reply to this message to continue the task.", "直接回复本条即可，任务会拿到你的回答接着做。");
 enqueue(
  to,
  translate(locale, "{AGENT} needs your answer for “{second}” in {space_id}.\n{fourth}\n\n{instructions}", "{AGENT} 在等你回答（任务「{second}」，{space_id}）：\n{fourth}\n\n{instructions}", {AGENT, second: short(task.title, 40), space_id: task.space_id, fourth: text.slice(0, 2500), instructions}),
  {taskId: task.id, kind: 'ask', ref: questionId},
 );
}

/** A work request waiting for approval goes to the owner's chat; replying 批准/拒绝 to it decides it (inbound.ts). */
export function announceRequest(taskId: string, who: string, where: string, text: string, fallback?: {space: string, kind: string, config: any} | null) {
 const to = ownerInbox(fallback);
 if (!to) return;
 const locale = localeForOrigin(to);
 const body = translate(locale, "{who} sent a request in “{where}”\n{third}\n\nReply “approve” or “reject” to this message. Task {fourth}", "{who} 在「{where}」请求：\n{third}\n\n回复本条「批准」或「拒绝」。任务 {fourth}", {who, where, third: text.slice(0, 1500), fourth: taskId.slice(0, 8)});
 enqueue(to, body, {taskId, kind: 'approval', ref: taskId});
}

/** A work request one of the owner's standing grants covers starts at once instead of waiting for him (grants.ts);
 *  returns the grant's name, or '' when none covers it (then announce it as before). */
export async function startGranted(taskId: string, space: string) {
 const g = grantRequest(taskId);
 if (!g) return '';
 event('approval', tr("Approved under standing grant “{name}”.", "按预先授权「{name}」直接批准了请求", {name: g.name}), space, taskId);
 await spaceInit(space);
 return g.name;
}

// Expire undecided requests two days after the first notice. Leave unannounced requests pending.
const REQUEST_EXPIRE_MS = 48 * 3600e3;
const WAITING_REQUESTS_SQL = "SELECT t.*,MIN(o.created) first_notice,COUNT(o.id) notices FROM tasks t JOIN outbox o ON o.task_id=t.id AND o.kind='approval' "
 + "WHERE t.status='awaiting_approval' GROUP BY t.id";
export function sweepRequests() {
 const rows = db.prepare(WAITING_REQUESTS_SQL).all() as any[];
 for (const t of rows) {
  const age = Date.now() - Date.parse(t.first_notice);
  if (age >= REQUEST_EXPIRE_MS) expireRequest(t);
 }
}
function expireRequest(t: any) {
 db.prepare("UPDATE tasks SET status='cancelled',error=?,updated=? WHERE id=? AND status='awaiting_approval'").run(translate(localeForTask(t), "Automatically closed after two days without approval.", "两天内没有得到批准，已自动关闭"), now(), t.id);
 event('task', translate(localeForTask(t), "The request was closed after two days without approval.", "请求两天内没有得到批准，已自动关闭"), t.space_id, t.id);
 const o = origin(t);
 // Only notify the requester of expiry in a direct conversation.
 if (!o.chatId || o.test || o.isOwner || !o.isPrivate) return;
 enqueue(o, translate(localeForOrigin(o,t.space_id), "“{first}” was closed without action. Send the request again if you still need it.", "这项请求暂时没有处理，已关闭：「{first}」。还需要的话请再说一声。", {first: short(t.title, 40)}), {taskId: null, kind: 'notice'});
}

/** An answer provides context only. Approval is a separate decision on a pending request. */
export function recordAnswer(q: {id: string, task_id: string}, answer: string) {
 db.exec('SAVEPOINT question_answer');
 try {
  const result = db.prepare('UPDATE questions SET answer=? WHERE id=? AND task_id=? AND answer IS NULL')
   .run(answer.slice(0, 10000), q.id, q.task_id);
  if (!result.changes) throw fail(tr("This question already has an answer.", "这个问题已经回答过了"), 409);
  const task = db.prepare('SELECT space_id,mode,approved,origin FROM tasks WHERE id=?').get(q.task_id);
  if (!task) throw fail(tr("Task not found.", "任务不存在"), 404);
  db.prepare('UPDATE tasks SET origin=? WHERE id=?').run(JSON.stringify(answeredOrigin(task)), q.task_id);
  db.exec('RELEASE question_answer');
 } catch (err) {
  db.exec('ROLLBACK TO question_answer; RELEASE question_answer');
  throw err;
 }
 event('answer', tr("The owner answered the task question.", "本人已回复任务问题"), null, q.task_id);
}

export function answerQuestion(id: string, answer: string) {
 if (!id) throw fail(tr("Question ID required.", "缺少问题编号"));
 let q: any = db.prepare('SELECT * FROM questions WHERE id=?').get(id);
 if (!q) {
  const matches = db.prepare('SELECT * FROM questions WHERE instr(id,?)=1 LIMIT 2').all(id);
  if (!matches.length) throw fail(tr("Question not found.", "没有这个问题"), 404);
  if (matches.length > 1) throw fail(tr("This prefix matches several questions. Enter more characters.", "前缀对应多个问题，请多给几位"), 409);
  q = matches[0];
 }
 recordAnswer(q, answer);
 return q;
}
