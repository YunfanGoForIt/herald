import {localeForOrigin, localeForTask, translate, withLocale} from '../i18n/server.ts';
import {systemMessage} from '../i18n/errors.ts';
// Event log, live SSE listener registry, and owner alert throttling/routing.
import {teamContext} from '../team/context.ts';
import {randomBytes} from 'node:crypto';
import {AGENT} from '../profile.mjs';
import {isSupervisor} from '../access/who.ts';
import {botChannels, channelOf} from '../channel.ts';
import {db} from './connection.ts';
import {wakeOutbox} from './outbox-wake.ts';
import {now} from './crypto.ts';
import {credential} from './settings.ts';
import type {TaskEvent} from '../extension-types.ts';
import {emitTaskEvent} from '../extension-hooks.ts';
import {extensions} from '../extension-loader.ts';

/** Called after every event; the dashboard's SSE stream subscribes here. */
export const listeners = new Set<(kind: string, space?: string | null, taskId?: string | null) => void>();

const BLOCKED_ALERT_WINDOW_MS = 10 * 60e3;
const recentBlockedAlerts = new Map<string, number>();

/** Suppresses identical repeated blocked owner alerts within a 10-minute window. */
export function shouldThrottleBlockedAlert(space: string | null, message: string, windowMs = BLOCKED_ALERT_WINDOW_MS): boolean {
 const t = Date.now();
 for (const [k, at] of recentBlockedAlerts) {
  if (t - at >= windowMs) recentBlockedAlerts.delete(k);
 }
 const key = `${space || ''}:${message.slice(0, 160)}`;
 const prev = recentBlockedAlerts.get(key);
 if (prev && t - prev < windowMs) return true;
 recentBlockedAlerts.set(key, t);
 return false;
}

// A task may speak a different language from the owner receiving its alert.
const headlines = [
 ['A task is waiting for your answer.', '任务有问题等待你回答'],
 ['Task needs attention.', '任务需要处理'],
 ['Task completed.', '任务已完成'],
 ['Harness exited. Task record retained.', '执行器退出，任务记录已保留'],
] as const;

function queueNotice(task: string, origin: any, message: string, title: string) {
 const locale = localeForOrigin(origin);
 const pair = headlines.find(([en,zh]) => message === en || message === zh);
 const headline = pair ? translate(locale,pair[0],pair[1]) : withLocale(locale, () => systemMessage(message));
 const body = translate(locale, '{AGENT}: {headline}\n{title}\nAsk me what happened to this task and I will check.',
  '{AGENT}：{headline}\n{title}\n问我「这个任务怎么了」我会查给你。', {AGENT,headline,title});
 db.prepare('INSERT INTO outbox(id,task_id,origin,body,created,kind) VALUES(?,?,?,?,?,?)')
  .run(randomBytes(16).toString('hex'), task, JSON.stringify(origin), body, now(), 'notice');
 wakeOutbox();
}

const taskEvents = new Set(['task', 'approval', 'running', 'blocked', 'complete', 'scheduled']);

/** A retry or handover is logged as progress for CLI consumers, but still changes task state. */
export function publishTaskState(task: string, kind = 'task', ts = now()) {
 if (!extensions.some(e => e.onEvent || e.onTaskEvent)) return;
 const row = db.prepare('SELECT space_id,status,executor,mode,approved,origin,session_key,execution_role,execution_profile FROM tasks WHERE id=?').get(task) as any;
 if (!row || (kind !== 'task' && row.status !== (kind === 'approval' ? 'queued' : kind))) return;
 const type = row.status === 'complete' ? 'task.completed' : 'task.' + row.status;
 withLocale(localeForTask(row),()=>emitTaskEvent({
  type, ts, taskId:task, spaceId:row.space_id, team:teamContext(row),
  data:{id:task,status:row.status,executor:row.executor,role:row.execution_role,profileId:row.execution_profile},
 } as TaskEvent));
}

export function event(kind: string, message: string, space: string | null = null, task: string | null = null, options?:{announced?:boolean}) {
 const ts = now();
 db.prepare('INSERT INTO events(space_id,task_id,kind,message,created) VALUES(?,?,?,?,?)').run(space, task, kind, message, ts);
 for (const listener of listeners) {
  try { listener(kind, space, task); } catch { /* a broken dashboard stream must not break the caller */ }
 }
 if (task && taskEvents.has(kind)) publishTaskState(task, kind, ts);

 // Questions and blocks (and completions of dashboard tasks) are pushed to the owner.
 if (options?.announced || !task || !['question', 'blocked', 'complete'].includes(kind)) return;
 const row: any = db.prepare("SELECT title,origin,mode FROM tasks WHERE id=? AND mode!='distill'").get(task);
 if (!row) return;
 const o = JSON.parse(row.origin || '{}');
 if (o.cli || o.test || (o.silent && kind === 'complete')) return;
 const fromDashboard = o.platform === 'dashboard';
 const ownChat = o.isPrivate && o.isOwner;
 if (kind === 'complete' && !fromDashboard) return;
 if (kind === 'blocked' && (ownChat || row.mode === 'qa') && !fromDashboard) return;
 if (kind === 'blocked' && shouldThrottleBlockedAlert(space, message)) return;

 const platform = String(o.platform || '');

 // Company tasks notify through that company's own bot where it can message the owner directly (Channel.ownerDM);
 // only global tasks use the supervisor's private chat.
 const company = o.configSpace && o.configSpace !== 'private' ? credential(o.configSpace, platform) : null;
 if (company?.enabled && !isSupervisor(o.configSpace, platform, company.appId) && channelOf(platform)?.ownerDM) {
  queueNotice(task, {
   platform, configSpace: o.configSpace, appId: company.appId, senderId: company.ownerId, chatId: null,
   openId: company.ownerId, isPrivate: true, ownerDM: true,
  }, message, row.title || '');
  return;
 }
 const kinds = botChannels();
 const bots = db.prepare(`SELECT space_id,kind FROM credentials WHERE kind IN (${kinds.map(() => '?').join(',') || "''"}) ORDER BY space_id`).all(...kinds) as any[];
 for (const bot of bots) {
  const c = credential(bot.space_id, bot.kind);
  if (!c?.enabled || !c.privateChatId || !isSupervisor(bot.space_id, bot.kind, c.appId)) continue;
  queueNotice(task, {
   platform: bot.kind, configSpace: bot.space_id, appId: c.appId, senderId: c.ownerId, chatId: c.privateChatId,
   isPrivate: true, privateOnly: true,
  }, message, row.title || '');
  break;
 }
}
