import {t as tr} from '../i18n/server.ts';
import {getLocale} from '../i18n/context.ts';
import {teamContext} from '../team/context.ts';
import {requireCurrentMembership} from '../team/policy.ts';
// What every broker route shares: the task behind a request (worker: token → task, fenced for CLI tasks), writes
// that run once (recorded), reads that taint the task with what they touched (tracked), the owner's chat app.
// Entry points: scheduleKey, worker, recorded, ownerConfig, tracked, trackedRecall.
import {requireConnection} from '../access/connections.ts';
import {effectiveTask} from '../access/authority.ts';
import {setWho} from '../observe.ts';
import {randomBytes} from 'node:crypto';
import {botChannels} from '../channel.ts';
import {writeFileSync, readFileSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, credential, getSetting, hash} from '../store.ts';
import {companyContext} from '../knowledge/company-context.ts';
import {recall} from '../knowledge/memory.ts';
import {fromHook, globalGroupAllowed, guestBlock, hookBlock, isSupervisor, taint} from '../access/index.ts';
import {peerSpaces} from '../access/disclosure.ts';
import {requireWebTaskAccess} from '../auth/web-task.ts';

const scheduleKeyPath = join(root, 'control', 'scheduler.key');
if (!existsSync(scheduleKeyPath)) writeFileSync(scheduleKeyPath, randomBytes(32).toString('base64url'), {mode: 0o600});
export const scheduleKey = readFileSync(scheduleKeyPath, 'utf8');

function httpError(message: string, statusCode: number, code?:string) {
 return Object.assign(new Error(message), {statusCode,code});
}

// A private-space task started from a chat app still needs the global permission it was started under.
function privateOriginAllowed(origin: any) {
 const c = credential(origin.configSpace, origin.platform);
 return c?.enabled && (origin.globalGroup
  ? globalGroupAllowed(origin.configSpace, origin.platform, c, origin.chatId)
  : (origin.isPrivate
   && isSupervisor(origin.configSpace, origin.platform, c.appId)
   && origin.senderId === c.ownerId
   && origin.chatId === c.privateChatId));
}

export function worker(req: any, allowCheckpoint = false) {
 const h = req.headers['x-api-key'] || req.headers.authorization?.replace(/^Bearer /, '');
 const w: any = h && db.prepare('SELECT * FROM worker_tokens WHERE token=? AND expires>?').get(hash(String(h)), Date.now());
 if (!w) throw httpError(tr("Invalid worker authorization.", "无效执行授权"), 401);
 const t: any = db.prepare('SELECT * FROM tasks WHERE id=?').get(w.task_id);
 if (!t || (!allowCheckpoint && ['cancelled', 'paused', 'blocked'].includes(t.status))) throw httpError(tr("Task stopped.", "任务已停止"), 403);
 setWho(req, 'task:' + t.id.slice(0, 8));
 // The route the router matched (it decodes %xx), not the raw text: the fences below are allowlists of paths.
 const url = req.routeOptions?.url || String(req.url).split('?')[0];
 const fence = guestBlock(t, url, req.body) || hookBlock(t, url, req.body);
 if (fence) throw httpError(fence, 403);
 const origin = JSON.parse(t.origin);
 if (origin.connectionGrantId && t.status !== 'running') throw httpError(tr('Connection task stopped.', '连接任务已停止。'),403);
 requireConnection(t,origin);
 requireCurrentMembership(t,origin);
 if (origin.platform === 'web') {
  requireWebTaskAccess(t, origin);
  if (t.status !== 'running') throw httpError(tr("Web task stopped.", "网页任务已停止"), 403);
  if (req.body?.spaceId && req.body.spaceId !== t.space_id) throw httpError(tr("This web task may only access its own space.", "只能访问当前网页任务的空间"), 403);
  if (url === '/transfer') throw httpError(tr("Web tasks cannot switch to a chat session.", "网页任务不能转入聊天会话"), 403);
 } else if (t.space_id === 'private' && origin.platform !== 'dashboard' && !fromHook(origin)) {
  const allowed = privateOriginAllowed(origin);
  if (!allowed) throw httpError(tr("Global access for this conversation changed. Authorize the task again.", "此会话的全局权限已变更，请重新授权任务"), 403, 'GLOBAL_ACCESS_CHANGED');
 }
 const task = effectiveTask(t);
 return {...w, task, locale:getLocale(), team:teamContext(task)};
}

export {recorded} from '../tasks/operations.ts';

export function ownerConfig(origin: any) {
 const space = origin.configSpace;
 if (space) {
  for (const kind of botChannels()) {
   const c = credential(space, kind);
   if (c?.enabled && (origin.platform === kind || !origin.platform || origin.platform === 'dashboard')) return {space, kind, config: c};
  }
 }
 const s = getSetting('supervisor');
 const c = s && credential(s.spaceId, s.kind);
 return c?.enabled ? {space: s.spaceId, kind: s.kind, config: c} : null;
}

function originOfTask(w: any): any {
 try { return JSON.parse(w?.task?.origin || '{}'); } catch { return {}; }
}
// The spaces a read touched, other than the task's own (and its configured peer spaces / shared).
function foreignSpaces(w: any, spaces: Set<string>) {
 const o = originOfTask(w);
 if (o.platform === 'web') return [...spaces].filter(x => x !== w.space_id);
 if (w.space_id === 'private' && o.globalGroup) {
  const ok = new Set(['shared', ...(o.configSpace ? peerSpaces(o.configSpace) : [])]);
  return [...spaces].filter(x => !ok.has(x));
 }
 const ok = new Set([w.space_id, 'shared', ...peerSpaces(w.space_id)]);
 return [...spaces].filter(x => x !== w.space_id && !ok.has(x) || (w.space_id === 'private' && x === 'private'));
}
function sameChatItem(o: any, x: any, taskId: string): boolean {
 if (!x || typeof x !== 'object') return false;
 if (x.id && (x.id === taskId || String(taskId).startsWith(String(x.id)))) return true;
 if (!o.chatId) return false;
 if (x.chat_id === o.chatId || x.chatId === o.chatId) return true;
 if (x.origin && String(x.origin).includes(o.chatId)) return true;
 return false;
}

// Every read of stored data marks the task with the spaces it touched.
export function tracked(w: any, fn: (w: any, b: any) => any, b: any) {
 const r = fn(w, b);
 const o = originOfTask(w);
 const spaces = new Set<string>();
 const visit = (x: any) => {
  if (Array.isArray(x)) x.forEach(visit);
  else if (x && typeof x === 'object') {
   if (typeof x.space_id === 'string' && !sameChatItem(o, x, w.task_id)) spaces.add(x.space_id);
   if (Array.isArray(x.spaces)) x.spaces.forEach((s: any) => typeof s === 'string' && spaces.add(s));
   for (const k of ['messages', 'records', 'task']) if (x[k]) visit(x[k]);
  }
 };
 visit(r);
 if (b?.spaceId && fn === companyContext && b?.section !== 'spaces') spaces.add(String(b.spaceId));
 if (fn === companyContext && !b?.spaceId && b?.section && b.section !== 'spaces') spaces.add(w.space_id);
 taint(w.task_id, foreignSpaces(w, spaces));
 return r;
}

// recall marks the task with every scope it read, like any other cross-company read.
export function trackedRecall(w: any, b: any) {
 const r: any = recall(w, b);
 const o = originOfTask(w);
 const items = r.items || [r];
 const spaces = new Set<string>(
  items
   .filter((x: any) => x?.space_id && !sameChatItem(o, x, w.task_id) && !(o.globalGroup && x.space_id === 'private' && o.chatId && x.place && String(x.place).includes(String(o.chatId))))
   .map((x: any) => x.space_id),
 );
 taint(w.task_id, foreignSpaces(w, spaces));
 return r;
}
