// Inbound message routing pipeline: hooks, small-talk filter, approvals/questions, slash commands, and task dispatch.
import {db, event, now, collabSettings} from '../../store.ts';
import {OWNER} from '../../profile.mjs';
import {
 record, chatContext, enqueue, ownerCommand, decide, approvalWords, rejectWords, agentBudgetOk, sessionBase, trivialKind, canContinueChat,
 markHandled, currentChatBranch, type Inbound,
} from '../collab.ts';
import {taskCreate, createAnswerTurn} from '../../tasks/scheduler.ts';
import {announceRequest, answerQuestion, startGranted} from '../../broker/desk.ts';
import {decideApproval} from '../../access/approvals.ts';
import {choiceKinds} from '../choices.ts';
import {inboundBefore, inboundCommand} from '../../extensions.ts';
import {globalGroupAllowed, isSupervisor} from '../../access/index.ts';
import {APPROVAL_CODE, APPROVAL_QUOTED} from '../owner-commands.ts';
import type {Channel, Received} from '../../channel.ts';
import {
 ambientCollect, archiveMessage, budgetDrop, burstCollect, decideHere, nudged, quietRefusal,
 shouldBypassTrivialAck, type BurstItem,
} from './admission.ts';

const APPROVAL_NO = /^(拒绝|不同意|驳回|不行|reject|deny|no\b)/i;
const TASK_PREFIX = /^\/任务\s+/;

/** One received message of `channel` for the scene `configSpace` (whose bot config is `config`). */
export async function receive(channel: Channel, configSpace: string, config: any, m: Inbound, x: Received) {
 const c = config;
 if (!m.messageId || !m.chatId) return;
 const {row, fresh, repliedTo, implicitThread} = record(configSpace, c.appId, m, x.self, c.ownerId || '');
 x.recorded?.(row, fresh);
 const ambient = fresh && !m.backfill && !row.addressed && !row.implicit && !m.isPrivate && !m.system && m.senderId !== x.self;
 if (ambient) ambientCollect(configSpace, channel, c, m, row);
 if (!fresh || m.backfill || !(row.addressed || (row.implicit && collabSettings().implicitReplies))) return;
 const implicit = !row.addressed, isOwner = !!c.ownerId && m.senderId === c.ownerId;
 if (channel.admit && !isOwner && !channel.admit(c, m.senderId)) {
  markHandled(row.id, 'ignored');
  event('collab', `${channel.label}里有未授权的用户发来消息（${m.senderId.slice(0, 8)}…），没有回复`, configSpace);
  return;
 }
 const privateEntry = isSupervisor(configSpace, channel.id, c.appId) && m.isPrivate && isOwner && !!c.privateChatId && m.chatId === c.privateChatId;
 const globalGroup = !!channel.globalGroups && !m.isPrivate && globalGroupAllowed(configSpace, channel.id, c, m.chatId);
 const space = privateEntry || globalGroup ? 'private' : configSpace;
 if (isOwner && m.isPrivate && repliedTo?.kind === 'question') {
  const id = await createAnswerTurn(repliedTo.id, m.text.trim());
  if (!id) markHandled(row.id, 'ignored');
  else {
   db.prepare('UPDATE chat_messages SET task_id=? WHERE id=?').run(id, row.id);
   void channel.react?.(c, m.messageId);
  }
  return;
 }
 if (!(isOwner && m.isPrivate && repliedTo?.kind === 'ask')) archiveMessage(space, channel, c, m);
 const origin = {
  platform: channel.id, configSpace, appId: c.appId, senderId: m.senderId, senderName: m.senderName, senderType: m.senderType,
  chatId: m.chatId, messageId: m.messageId, threadId: m.threadId || null, isPrivate: m.isPrivate, globalGroup, isOwner, selfId: x.self,
  ...(implicitThread ? {implicitThread: true} : {}), ...(x.origin || {}),
 };
 const command0 = nudged(c.appId, m) || m.text.trim();
 const hookRes = await inboundBefore({...m, text: command0}, {channel, configSpace, space, origin, isOwner, row, repliedTo, implicit});
 if (hookRes?.drop) {
  markHandled(row.id, 'ignored');
  return;
 }
 if (typeof hookRes?.reply === 'string') {
  enqueue(origin, hookRes.reply, {kind: 'notice'});
  markHandled(row.id, 'replied');
  return;
 }
 const command = typeof hookRes?.m?.text === 'string' ? hookRes.m.text.trim() : command0;
 const link = (id: string) => {
  db.prepare('UPDATE chat_messages SET task_id=? WHERE id=?').run(id, row.id);
  if (!implicit) void channel.react?.(c, m.messageId);
 };
 const small = !command.startsWith('/') && !x.hasFiles ? trivialKind(command, m.senderType === 'app') : null;
 if (small && !shouldBypassTrivialAck(c, m, command, small, repliedTo, x.self)) {
  if (channel.react) {
   markHandled(row.id, implicit ? 'ignored' : 'reacted');
   const cs = collabSettings();
   if (!implicit) void channel.react(c, m.messageId, small === 'ack' ? cs.okEmoji || 'Get' : cs.socialEmoji || 'OBSESSED');
  } else {
   const quick = implicit ? null : channel.greet?.(command, isOwner) || null;
   markHandled(row.id, quick ? 'replied' : 'ignored');
   if (quick) enqueue(origin, quick, {kind: 'notice'});
  }
  return;
 }
 if (implicit) {
  if (m.senderType === 'app' && !agentBudgetOk(c.appId, m.chatId, false)) return;
  const id = await taskCreate(space, '旁听：' + command.replace(/\s+/g, ' ').slice(0, 70), command, 'qa', {...origin, implicit: true}, true);
  link(id);
  return;
 }
 if (isOwner && repliedTo?.ref && repliedTo.kind === 'ask') {
  try {
   answerQuestion(repliedTo.ref, command);
   enqueue(origin, '已转给任务，它会接着做。', {kind: 'notice'});
  } catch (e: any) { enqueue(origin, e.message, {kind: 'notice'}); }
  markHandled(row.id, 'reacted');
  return;
 }
 if (isOwner && repliedTo?.ref) {
  const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(repliedTo.ref);
  if (t && repliedTo.kind === 'approval' && t.status === 'awaiting_approval' && (approvalWords.test(command) || rejectWords.test(command))) {
   const yes = approvalWords.test(command);
   decide(t, yes);
   if (quietRefusal(origin, yes)) void channel.react?.(c, m.messageId, collabSettings().okEmoji || 'Get');
   else enqueue(origin, yes ? `已批准：${t.title}` : `已拒绝：${t.title}`, {kind: 'notice'});
   link(t.id);
   return;
  }
 }
 if (isOwner) {
  const plain = command.replace(/<at[^>]*>[^<]*<\/at>/g, '').replace(/^@\S+\s+/, '').trim();
  for (const [kind, k] of choiceKinds()) {
   if (!k.answer) continue;
   const hit = plain.match(k.answer.pattern);
   const ref = hit ? hit[1] : repliedTo?.kind === kind && repliedTo.ref && k.answer.quoted.test(plain) ? String(repliedTo.ref) : null;
   if (!ref) continue;
   let reply: string;
   try { reply = k.answer.handle(ref); } catch (e: any) { reply = String(e?.message || e); }
   enqueue(origin, reply, {kind: 'notice'});
   markHandled(row.id, 'reacted');
   void channel.react?.(c, m.messageId, collabSettings().okEmoji || 'Get');
   return;
  }
  const code = plain.match(APPROVAL_CODE);
  const quoted = repliedTo?.kind === 'opapproval' && repliedTo.ref && APPROVAL_QUOTED.test(plain);
  if (code || quoted) {
   const yes = !APPROVAL_NO.test(plain);
   try {
    const r = decideApproval(code ? code[2] : repliedTo.ref, yes);
    const after = r.followUp ? '\n申请它的任务已经结束，已开一轮接着执行，结果回到原来的对话。' : '';
    if (!quietRefusal(origin, yes)) enqueue(origin, `${yes ? '已批准' : '已拒绝'} ${r.id}：${r.summary.slice(0, 150)}${after}`, {kind: 'notice'});
   } catch (e: any) { enqueue(origin, e.message, {kind: 'notice'}); }
   markHandled(row.id, 'reacted');
   void channel.react?.(c, m.messageId, collabSettings().okEmoji || 'Get');
   return;
  }
  const said = decideHere(plain, origin);
  if (said) {
   if (!quietRefusal(origin, !/^已拒绝/.test(said))) enqueue(origin, said, {kind: 'notice'});
   markHandled(row.id, 'reacted');
   void channel.react?.(c, m.messageId, collabSettings().okEmoji || 'Get');
   return;
  }
 }
 if (isOwner && command.startsWith('/')) {
  const reply = ownerCommand(command, {space, origin, sessionBase: sessionBase(space, origin)});
  if (reply) {
   enqueue(origin, reply, {kind: 'notice'});
   return;
  }
 }
 if (command.startsWith('/')) {
  const extReply = await inboundCommand(command, {space, origin, sessionBase: sessionBase(space, origin), isOwner, m});
  if (extReply) {
   enqueue(origin, extReply, {kind: 'notice'});
   markHandled(row.id, 'replied');
   return;
  }
 }
 if (m.senderType === 'app' && !agentBudgetOk(c.appId, m.chatId)) {
  budgetDrop(channel, c, m, row, configSpace);
  return;
 }
 const memberDirect = !isOwner && m.senderType !== 'app';
 const delegated = memberDirect;
 if (!implicit) void channel.react?.(c, m.messageId);
 const CONTINUATION_RE = /^(直接|继续|开始|用这|改一下|按这|再|补|顺便|还有|好的|行|可以|对|是的|嗯)/;
 const linkOnly = (id: string) => db.prepare('UPDATE chat_messages SET task_id=? WHERE id=?').run(id, row.id);
 const item: BurstItem = {command, origin, link: linkOnly, continued: repliedTo?.task_id || null};
 const key = JSON.stringify([space, channel.id, c.appId, m.chatId, m.threadId, m.senderType, m.senderId, isOwner]);
 burstCollect(key, item, async (items) => {
  const requested = items.some(i => TASK_PREFIX.test(i.command));
  const work = isOwner || requested || delegated;
  const prompt = items.map(i => i.command.replace(TASK_PREFIX, '')).join('\n\n');
  const last = items[items.length - 1], at = last.origin;
  const incoming = delegated ? {...at, delegated: true} : at;
  const approved = !work || isOwner || delegated;
  const source = {space_id: space, mode: work ? 'work' : 'qa', approved, origin: incoming};
  // Resolve the quote at flush time. A burst may span several messages and a change of task state.
  const quotes = [...new Set(items.map(i => i.continued).filter(Boolean))];
  const quoted: any = quotes.length === 1 && db.prepare('SELECT id,origin,mode,approved,space_id,session_key FROM tasks WHERE id=?').get(quotes[0]!);
  const sessionKey = canContinueChat(source, quoted) && currentChatBranch(quoted) ? quoted.session_key : null;
  if (work && !requested && at.chatId && prompt.length <= 3000 && (!quotes.length || sessionKey)) {
   const active: any = db.prepare(`SELECT id,origin,mode,approved,space_id,session_key FROM tasks WHERE space_id=? AND mode='work' AND status='running'
    AND json_extract(origin,'$.appId')=? AND json_extract(origin,'$.chatId')=?
    AND json_extract(origin,'$.senderId')=? AND (? IS NULL OR id=?)
    AND coalesce(json_extract(origin,'$.threadId'),'')=? AND coalesce(json_extract(origin,'$.implicit'),0)=0
    ORDER BY created DESC LIMIT 1`).get(space, c.appId, at.chatId, at.senderId, quoted?.id || null, quoted?.id || null, at.threadId || '');
   const hasAtt = /\[(?:文件|图片)(?:\s|\]|：|:)|img_v|file_v/.test(prompt);
   const shortCont = prompt.length <= 80 && CONTINUATION_RE.test(prompt.replace(/<at[^>]*>[^<]*<\/at>/g, '').replace(/^@\S+\s+/, '').trim());
   if (canContinueChat(source, active) && (quoted || hasAtt || shortCont) && currentChatBranch(active)) {
    const who = isOwner ? `${OWNER}本人` : (at.senderName || at.senderId || '成员');
    const notice = `【同一会话的新补充】${who}：${prompt}\n已合并进当前正在进行的任务（不另开并发分支）；若为补充材料或催办/确认，直接纳入本轮处理，避免重复回执或交多版成品。`;
    const payload = JSON.stringify({
     space, title: prompt.replace(/\s+/g, ' ').slice(0, 80), prompt, mode: 'work',
     origin: incoming, approved: now(),
    });
    db.prepare('INSERT INTO task_notices(task_id,from_task,text,created,payload) VALUES(?,NULL,?,?,?)')
     .run(active.id, notice, now(), payload);
    for (const i of items) i.link(active.id);
    event('progress', `同会话补充消息/附件已合并到在途任务 ${active.id.slice(0, 8)}`, space, active.id);
    return;
   }
  }
  const id = await taskCreate(
   space, prompt.replace(/\s+/g, ' ').slice(0, 80), prompt, source.mode, incoming, approved, sessionKey,
  );
  for (const i of items) i.link(id);
  channel.typing?.(c, at);
  const granted = work && !isOwner && !delegated ? await startGranted(id, space) : '';
  if (granted) enqueue(at, `按${OWNER}的预先授权「${granted}」直接开始（${id.slice(0, 8)}）。`, {taskId: id, kind: 'notice'});
  if (work && !isOwner && !delegated && !granted) {
   enqueue(at, `已记录请求，等待${OWNER}批准（${id.slice(0, 8)}）。`, {taskId: id, kind: 'notice'});
   const where = chatContext(c.appId, m.chatId, now()).chatName || `${channel.appName}${m.isPrivate ? '私聊' : '群聊'}`;
   const who = `${m.senderName || m.senderId}${m.senderType === 'app' ? '（agent）' : ''}`;
   announceRequest(id, who, where, prompt, {space: configSpace, kind: channel.id, config: c});
  }
 });
}
