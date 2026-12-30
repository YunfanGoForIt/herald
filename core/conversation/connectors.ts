import {randomUUID} from 'node:crypto';
import {db, credential, getSetting, setSetting, event, now, collabSettings} from '../store.ts';
import {ownerDestination, enqueue} from './collab.ts';
import {outboundCardProblems, prepareOutbound} from './outbound.ts';
import {allChannels, botChannels, channelIds, channelOf, channelTool, type CardCloseState, type RichMessage} from '../channel.ts';
import {receive} from './inbound.ts';
import {currentChannelRecipient} from '../team/policy.ts';
import {channelHooks} from './channel-hooks.ts';
import {taskRoots} from '../container/files.ts';
import {gitlabTool} from '../tools/gitlab.ts';
import {gitRemoteTool} from '../tools/gitremote.ts';
import {githubTool} from '../tools/github.ts';
import {opsTool} from '../broker/ops.ts';
import {OWNER} from '../profile.mjs';
import {disclosable, globalGroupAllowed, isSupervisor, ownerReleased, ownerSeat} from '../access/index.ts';
const connections=new Map<string,{stop?: () => void}>();
// inbound replies look up Herald's sent messages by platform id. (outbox_status index lives in core/db/schema.ts.)
db.exec('CREATE INDEX IF NOT EXISTS outbox_platform_message ON outbox(platform_message_id)');
// down: the connection could not start (start() threw); the card shows it as needing action until a start succeeds.
function status(space:string,kind:string,message:string,down=false){const c=getSetting('connections',{});c[space+':'+kind]={message,updated:now(),...(down?{down:true}:{})};setSetting('connections',c);event(down?'error':'connection',message,space);}
// Connections: every configured bot of every channel (channels/<id>/channel.ts) is started here; messages go to the
// shared pipeline (inbound.ts).
// A channel whose start() throws is marked down (logged, an error event, the card needs action); the others and the
// service keep going. Returns whether it started.
export async function restartConnectors(space: string, kind: string) {
 const key = space + ':' + kind, old = connections.get(key);
 connections.delete(key);
 try { old?.stop?.(); } catch {}
 const ch = channelOf(kind), config = credential(space,kind);
 if (!ch || !config?.enabled) return false;
 // A slower start may finish after a reconfiguration. Only the newest
 // connection can publish events or own the stop handle.
 const slot: {stop?: () => void} = {};
 connections.set(key,slot);
 const current = () => connections.get(key) === slot;
 const hooks = channelHooks(kind,space,config.appId);
 try {
  const handle = await ch.start(space,config,{
   dispatchChannelEvent: async ev => { if (current()) await hooks.dispatchChannelEvent(ev); },
   submitCardForm: async (ext,form) => {
    if (!current()) throw new Error('连接已更新');
    return hooks.submitCardForm(ext,form);
   },
   receive: async (m,x) => {
    if (!current()) return;
    const live = credential(space,kind);
    if (live?.enabled && live.appId === config.appId) await receive(ch,space,live,m,x);
   },
   status: text => { if (current()) status(space,kind,text); },
  });
  if (!current()) { handle?.stop?.(); return false; }
  if (handle?.stop) slot.stop = () => handle.stop?.();
 } catch {
  if (current()) {
   connections.delete(key);
   status(space,kind,'连接启动失败，请检查渠道配置',true);
  }
  return false;
 }
 const live = getSetting('connections',{}) || {};
 if (live[key]?.down) { delete live[key]; setSetting('connections',live); }
 return true;
}
/** One catch-up pass of every channel that polls. */
export const pollNow=async()=>{for(const ch of allChannels())if(ch.poll){try{await ch.poll({receive:(space,c,m,x)=>receive(ch,space,c,m,x)});}catch(e:any){event('error',`${ch.label} 群消息巡检失败：`+String(e?.message).slice(0,200));}}};
export async function startConnectors(){const kinds=channelIds();for(const c of db.prepare(`SELECT space_id,kind FROM credentials WHERE kind IN (${kinds.map(()=>'?').join(',')||"''"})`).all(...kinds) as any[])await restartConnectors(c.space_id,c.kind);
 const tick=()=>{void pollNow().catch(e=>event('error','群消息巡检失败：'+String(e?.message).slice(0,200))).finally(()=>{setTimeout(tick,collabSettings().pollSeconds*1000).unref();});};setTimeout(tick,15000).unref();}
// A send with no definite answer (timeout, 5xx, rate limit) is retried after these delays, within RETRY_WINDOW_MS of
// its first try, on channels where a repeat cannot post twice; a refusal fails at once; anything else stays 'unknown'.
const RETRY_MS=[30e3,120e3,600e3],RETRY_WINDOW_MS=50*60e3;
export function undelivered(o:any,error:string,t:any,refused=false,retryable=false){
 let origin:any={};try{origin=JSON.parse(o.origin);}catch{}
 const n=(o.attempts||0)+1,since=Date.parse(o.not_before||o.created);
 if(!refused&&(retryable||channelOf(origin.platform)?.idempotentDelivery)&&n<=RETRY_MS.length&&Date.now()-since<RETRY_WINDOW_MS){
  db.prepare("UPDATE outbox SET status='pending',attempts=?,retry_at=?,error=? WHERE id=?").run(n,new Date(Date.now()+RETRY_MS[n-1]).toISOString(),error,o.id);
  return;
 }
 // A retryable pre-send failure (e.g. prepare failed) is proven not delivered, so mark 'failed' rather than 'unknown'.
 const isFailed=refused||retryable;
 const status=isFailed?'failed':'unknown';
 db.prepare('UPDATE outbox SET status=?,attempts=?,error=? WHERE id=?').run(status,n,(isFailed?'平台拒绝：':'投递未确认（为避免重复发送不再重试）：')+error,o.id);
 event('delivery',`消息${isFailed?'发送失败':'投递未确认'}：${error.slice(0,200)}`,t?.space_id||null,o.task_id);
 // Whoever asked got nothing: the owner hears of it (not for his own notices, which would only fail the same way).
 if(['result','message','question'].includes(o.kind)&&!origin.privateOnly&&!origin.ownerDM){
  const where=origin.isPrivate?'私聊':'群里';
  queuePrivateBrief(`⚠️ 一条发往${where}的回复没有${refused?'发出去（平台拒绝）':retryable?'发出去（发送失败）':'确认送达'}：${error.slice(0,160)}\n任务：${o.task_id?String(o.task_id).slice(0,8):'无'}\n开头：${String(o.body).replace(/\s+/g,' ').slice(0,120)}`);
 }
}
let delivering=false,deliverAgain=false,recovered=false;
const blockOutbox=(id:string,error:string)=>db.prepare("UPDATE outbox SET status='blocked',error=? WHERE id=?").run(error,id);
export async function deliverOutbox(){
 // Called on every enqueue (and every 3 s as a fallback); a call during a pass runs another pass right after it.
 if(delivering){deliverAgain=true;return;}delivering=true;
 try{
  // A send cut off by a restart may or may not have reached the platform: retried where that is safe, else left for the owner.
  if(!recovered){recovered=true;for(const o of db.prepare("SELECT * FROM outbox WHERE status='sending'").all() as any[])undelivered(o,'服务重启时正在投递，结果未确认',null);}
  // Timed messages (send_message at) wait for their time; the 3 s fallback pass picks them up when it comes.
  for(const o of db.prepare("SELECT * FROM outbox WHERE status='pending' AND (not_before IS NULL OR not_before<=?) AND (retry_at IS NULL OR retry_at<=?) ORDER BY coalesce(not_before,created) LIMIT 10").all(now(),now()) as any[]){
   let origin=JSON.parse(o.origin);
   // Older operation notifications only kept the approval reference. Recover their source before touching a channel.
   const approval:any=!o.task_id&&o.kind==='opapproval'&&db.prepare('SELECT task_id FROM op_approvals WHERE id=?').get(o.ref);
   const sourceId=o.task_id||approval?.task_id;
   const t:any=sourceId&&db.prepare('SELECT id,space_id,taint,origin,mode,approved,session_key,status FROM tasks WHERE id=?').get(sourceId);
   if(o.not_before&&t?.status==='cancelled'){blockOutbox(o.id,'任务已取消，定时消息不再发送');continue;}
   if(origin.test||JSON.parse(t?.origin||'{}').test){
    blockOutbox(o.id,'测试任务仅在终端显示');
    if(t)event('cli_message',o.body,t.space_id,t.id);
    continue;
   }
   const c=credential(origin.configSpace,origin.platform);
   // A bot that was removed, replaced or switched off will never deliver this; don't let it hold up the queue.
   if(!c||String(c.appId)!==String(origin.appId)){blockOutbox(o.id,'机器人连接已删除或已更换');continue;}
   if(!currentChannelRecipient(origin)){blockOutbox(o.id,'成员身份或工作空间权限已变更');continue;}
   if(!c.enabled){blockOutbox(o.id,'机器人连接已停用');continue;}
   if(origin.globalGroup&&!globalGroupAllowed(origin.configSpace,origin.platform,c,origin.chatId)){blockOutbox(o.id,'该群的全局权限已撤销');continue;}
   // Group delivery follows what the task actually read: anything beyond this company and shared knowledge goes to the owner only.
   if(t&&o.kind!=='notice'&&!ownerSeat(origin)&&!ownerReleased(t)&&!disclosable(t,origin)){
    const asker=JSON.parse(t.origin||'{}');if(!asker.isOwner)enqueue(origin,`这项涉及其他公司或私人资料，结果已转给${OWNER}。`,{kind:'notice'});
    origin={...ownerDestination(origin.configSpace,origin.platform,c),messageId:null};
    db.prepare('UPDATE outbox SET origin=? WHERE id=?').run(JSON.stringify(origin),o.id);
   }
   const ownerOnly=(t?.space_id==='private'&&origin.isPrivate)||origin.privateOnly;
   if(ownerOnly&&(!isSupervisor(origin.configSpace,origin.platform,c.appId)||!origin.isPrivate||origin.senderId!==c.ownerId||origin.chatId!==c.privateChatId)){blockOutbox(o.id,'私人结果投递边界不匹配');continue;}
   if(origin.ownerDM&&origin.openId!==c.ownerId){blockOutbox(o.id,'本人私信对象不匹配');continue;}
   db.prepare("UPDATE outbox SET status='sending',delivered_as_card=0 WHERE id=?").run(o.id);
   try{
    const files=JSON.parse(o.attachments||'[]') as {path:string,name:string}[];
    // Attachments are read only from the sending task's own folders (checked again here, at the moment of reading).
    const roots=t?taskRoots(t):[];
    const ch=channelOf(origin.platform);if(!ch)throw new Error('通道未加载：'+origin.platform);
    const platformId=await ch.deliver(c,origin,o,files,roots);
    db.prepare("UPDATE outbox SET status='sent',platform_message_id=?,sent=? WHERE id=?").run(platformId,now(),o.id);
   }catch(e:any){undelivered(o,String(e?.response?.data?.msg||e?.message||e).slice(0,300),t,!!e?.refused,!!e?.retryable);}
  }
 }finally{delivering=false;if(deliverAgain){deliverAgain=false;setImmediate(()=>void deliverOutbox().catch(()=>{}));}}
}
export async function performTool(w:any,body:any,_saveDoc:any){
 // A channel's own tool (e.g. Feishu's lark), then the core's tools.
 const ct=channelTool(String(body?.tool||''));if(ct)return ct.run(w,body);
 if(body?.tool==='gitlab')return gitlabTool(w,body);
 if(body?.tool==='git')return gitRemoteTool(w,body);
 if(body?.tool==='github')return githubTool(w,body);
 if(body?.tool==='ops')return opsTool(w,body);
 throw Object.assign(new Error('未知工具'),{statusCode:400});
}
/** A message to the owner's private chat with the supervisor bot; rich: its structured form (shown as a card). */
export function queuePrivateBrief(text:string,rich?:RichMessage){
 const kinds=botChannels();for(const row of db.prepare(`SELECT space_id,kind FROM credentials WHERE kind IN (${kinds.map(()=>'?').join(',')||"''"}) ORDER BY space_id`).all(...kinds) as any[]){const c=credential(row.space_id,row.kind);if(!c?.enabled||!c.privateChatId||!isSupervisor(row.space_id,row.kind,c.appId))continue;
 const origin={platform:row.kind,configSpace:row.space_id,appId:c.appId,senderId:c.ownerId,chatId:c.privateChatId,isPrivate:true};
 db.prepare('INSERT INTO outbox(id,task_id,origin,body,created,rich) VALUES(?,?,?,?,?,?)').run(randomUUID(),null,JSON.stringify({...origin,privateOnly:true}),text,now(),rich?JSON.stringify(rich):null);break;
 }
}

const redrawing = new Set<string>();
/** Changes the structured form of a message already sent and redraws it where the platform can (a digest card kept
 *  current through the day). False when it can't (not sent yet, no card, platform without redraw): send a new one. */
export async function redrawSent(outboxId: string, rich: RichMessage, body: string): Promise<boolean> {
 const o: any = db.prepare("SELECT * FROM outbox WHERE id=? AND status='sent' AND platform_message_id IS NOT NULL").get(outboxId);
 if (!o) return false;
 const origin = JSON.parse(o.origin || '{}');
 const ch = channelOf(origin.platform);
 const c = ch && credential(origin.configSpace, ch.id);
 if (!currentChannelRecipient(origin) || !ch?.redraw || !c?.enabled || c.appId !== origin.appId || origin.test || redrawing.has(o.id)) return false;
 const task: any = o.task_id && db.prepare('SELECT * FROM tasks WHERE id=?').get(o.task_id);
 if (o.task_id && (!task || JSON.parse(task.origin).test)) return false;
 if (origin.globalGroup && !globalGroupAllowed(origin.configSpace, origin.platform, c, origin.chatId)) return false;
 if (origin.ownerDM && origin.openId !== c.ownerId) return false;
 if (origin.privateOnly || (task?.space_id === 'private' && origin.isPrivate)) {
  if (!origin.isPrivate || !isSupervisor(origin.configSpace, origin.platform, c.appId)
    || c.ownerId !== origin.senderId || c.privateChatId !== origin.chatId) return false;
 }
 if (task && !ownerSeat(origin) && !ownerReleased(task) && !disclosable(task,origin)) return false;
 redrawing.add(o.id);
 try {
  const next = prepareOutbound(origin, body, rich);
  if (!next.rich || outboundCardProblems(origin,task,next.body,next.rich).length) return false;
  const serialized = JSON.stringify(next.rich);
  await ch.redraw(c, o.platform_message_id, {...o, rich: serialized, body: next.body});
  // Keep the previous submission schema if the remote edit failed.
  return !!db.prepare("UPDATE outbox SET rich=?,body=? WHERE id=? AND status='sent' AND platform_message_id=?")
   .run(serialized, next.body, o.id, o.platform_message_id).changes;
 } catch {
  event('delivery', '更新卡片失败', origin.configSpace, o.task_id || null);
  return false;
 } finally { redrawing.delete(o.id); }
}

const VALID_CLOSE_STATES = new Set<CardCloseState>(['superseded', 'expired', 'resolved', 'cancelled']);

export type CloseCardsTarget = {
 platform: string;
 configSpace: string;
 appId: string;
 recipient: {chatId?: string; openId?: string; senderId?: string};
 issuer: string;
 supersedeKey?: string;
 outboxIds?: string[];
 /** Optional replacement outbox id: closure proceeds only once it is confirmed delivered as an interactive card. */
 replacedByOutboxId?: string;
 state: CardCloseState;
};

export type CloseCardsResult = {
 closed: number;
 patched: number;
 patchFailed: number;
 closedIds: string[];
 skippedReason?: 'invalid_target' | 'replacement_not_delivered' | 'replacement_not_card' | 'replacement_scope_mismatch';
};

function recipientMatches(origin: any, recipient: CloseCardsTarget['recipient']): boolean {
 if (recipient.chatId && origin?.chatId !== recipient.chatId) return false;
 if (recipient.openId && (origin?.openId || origin?.senderId) !== recipient.openId) return false;
 if (recipient.senderId && (origin?.senderId || origin?.openId) !== recipient.senderId) return false;
 return true;
}

function issuerOfRich(rich: any): string {
 return String(rich?.issuer || rich?.form?.extension || '');
}

/**
 * Explicitly closes previously delivered interactive cards matching workspace, app, recipient, and issuer.
 * - When `replacedByOutboxId` is supplied, requires confirmed interactive card delivery (`status='sent'` and
 *   `delivered_as_card=1`) so held, suppressed, scheduled, retrying, or plain-text-fallback sends leave old controls intact.
 * - Matches scope in SQL (no global LIMIT truncation) and processes rows in original send order.
 * - Persists the typed `closedState` locally before any network patch so callbacks and retries are invalidated immediately
 *   even if patching fails, while leaving pending approval decisions (`op_approvals` / `tasks`) untouched.
 */
export async function closeCards(target: CloseCardsTarget): Promise<CloseCardsResult> {
 const empty = (skippedReason?: CloseCardsResult['skippedReason']): CloseCardsResult => ({
  closed: 0, patched: 0, patchFailed: 0, closedIds: [], ...(skippedReason ? {skippedReason} : {}),
 });
 if (!target || !VALID_CLOSE_STATES.has(target.state)) return empty('invalid_target');
 const platform = String(target.platform || '').trim();
 const configSpace = String(target.configSpace || '').trim();
 const appId = String(target.appId || '').trim();
 const issuer = String(target.issuer || '').trim();
 const recipient = target.recipient || {};
 const hasRecipient = !!(recipient.chatId || recipient.openId || recipient.senderId);
 const supersedeKey = target.supersedeKey ? String(target.supersedeKey).trim() : '';
 const outboxIds = Array.isArray(target.outboxIds) ? target.outboxIds.map(String).filter(Boolean) : [];
 if (!platform || !configSpace || !appId || !issuer || !hasRecipient || (!supersedeKey && !outboxIds.length)) {
  return empty('invalid_target');
 }

 let replacementRowId: number | null = null;
 const replacedBy = target.replacedByOutboxId ? String(target.replacedByOutboxId).trim() : '';
 if (replacedBy) {
  const rep: any = db.prepare('SELECT rowid, * FROM outbox WHERE id=?').get(replacedBy);
  if (!rep || rep.status !== 'sent' || !rep.platform_message_id) {
   return empty('replacement_not_delivered');
  }
  if (Number(rep.delivered_as_card) !== 1) {
   return empty('replacement_not_card');
  }
  let repOrigin: any = null, repRich: any = null;
  try { repOrigin = JSON.parse(rep.origin || '{}'); repRich = rep.rich ? JSON.parse(rep.rich) : null; } catch {}
  if (!repOrigin || !repRich || repOrigin.platform !== platform || repOrigin.configSpace !== configSpace
    || String(repOrigin.appId) !== appId || !recipientMatches(repOrigin, recipient)
    || issuerOfRich(repRich) !== issuer || (supersedeKey && repRich.supersedeKey !== supersedeKey)) {
   return empty('replacement_scope_mismatch');
  }
  replacementRowId = Number(rep.rowid);
 }

 const where: string[] = [
  "status='sent'",
  'platform_message_id IS NOT NULL',
  'rich IS NOT NULL',
  'delivered_as_card=1',
  "json_extract(origin,'$.platform')=?",
  "json_extract(origin,'$.configSpace')=?",
  "json_extract(origin,'$.appId')=?",
  "COALESCE(json_extract(rich,'$.issuer'), json_extract(rich,'$.form.extension'))=?",
  "json_extract(rich,'$.closedState') IS NULL",
 ];
 const params: any[] = [platform, configSpace, appId, issuer];

 if (recipient.chatId) {
  where.push("json_extract(origin,'$.chatId')=?");
  params.push(recipient.chatId);
 }
 if (recipient.openId) {
  where.push("COALESCE(json_extract(origin,'$.openId'), json_extract(origin,'$.senderId'))=?");
  params.push(recipient.openId);
 }
 if (recipient.senderId) {
  where.push("COALESCE(json_extract(origin,'$.senderId'), json_extract(origin,'$.openId'))=?");
  params.push(recipient.senderId);
 }
 if (supersedeKey) {
  where.push("json_extract(rich,'$.supersedeKey')=?");
  params.push(supersedeKey);
 }
 if (outboxIds.length) {
  where.push(`id IN (${outboxIds.map(() => '?').join(',')})`);
  params.push(...outboxIds);
 }
 if (replacedBy && replacementRowId !== null) {
  where.push('id!=? AND rowid<?');
  params.push(replacedBy, replacementRowId);
 }

 const rows = db.prepare(
  `SELECT rowid, * FROM outbox WHERE ${where.join(' AND ')} ORDER BY COALESCE(sent, created) ASC, rowid ASC`
 ).all(...params) as any[];

 const ch = channelOf(platform);
 const c = ch && credential(configSpace, ch.id);
 const canPatch = !!(ch?.redraw && c?.enabled && String(c.appId) === appId);

 const closedRows: {row: any; serialized: string}[] = [];
 // Phase 1: Invalidate all matched cards synchronously in SQLite before awaiting any network edit.
 for (const o of rows) {
  let origin: any = null, oldRich: RichMessage | null = null;
  try { origin = JSON.parse(o.origin || '{}'); oldRich = JSON.parse(o.rich); } catch { continue; }
  if (!origin || !oldRich || origin.test || oldRich.closedState) continue;
  const closedRich: RichMessage = {
   ...oldRich,
   closedState: target.state,
   buttons: undefined,
   form: undefined,
   note: undefined,
  };
  delete closedRich.buttons;
  delete closedRich.form;
  delete closedRich.note;
  const serialized = JSON.stringify(closedRich);
  const updated = db.prepare(
   "UPDATE outbox SET rich=? WHERE id=? AND status='sent' AND platform_message_id=? AND json_extract(rich,'$.closedState') IS NULL"
  ).run(serialized, o.id, o.platform_message_id);
  if (updated.changes) closedRows.push({row: o, serialized});
 }

 // Phase 2: Best-effort remote redraw in original send order; failures never restore old controls.
 let patched = 0, patchFailed = 0;
 for (const {row, serialized} of closedRows) {
  if (!canPatch || redrawing.has(row.id)) {
   if (canPatch) patchFailed++;
   continue;
  }
  redrawing.add(row.id);
  try {
   await ch!.redraw!(c, row.platform_message_id, {...row, rich: serialized});
   patched++;
  } catch {
   patchFailed++;
   event('delivery', '关闭卡片远程更新失败（本地回调已失效）', configSpace, row.task_id || null);
  } finally {
   redrawing.delete(row.id);
  }
 }

 return {
  closed: closedRows.length,
  patched,
  patchFailed,
  closedIds: closedRows.map(x => String(x.row.id)),
 };
}
