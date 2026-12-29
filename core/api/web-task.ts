// Both dashboard entry points share the same admission and private approval notice.
// Never forward the full Web prompt or image references to an external channel.
import type {Actor} from '../auth/guard.ts';
import {announceRequest} from '../broker/inbox.ts';
import {event} from '../store.ts';
import {taskCreate} from '../tasks/scheduler.ts';

export async function createDashboardTask(actor: Actor, space: string, title: string, prompt: string,
 mode: string, context: Record<string, unknown> = {}, sessionKey?: string) {
 const origin = {...context, platform:actor.isOwner ? 'dashboard' : 'web', userId:actor.userId, isOwner:actor.isOwner};
 const id = await taskCreate(space, title, prompt, mode, origin, actor.isOwner, sessionKey);
 if (!actor.isOwner) {
  try {
   const who = actor.displayName.replace(/\s+/g,' ').slice(0,80);
   const action = mode === 'qa' ? '申请只读问答' : '申请执行工作';
   announceRequest(id, who, '网页 · ' + space, context.webThread ? action + '（网页对话，正文仅在任务详情中显示）' : action + ' · ' + title.replace(/\s+/g,' ').slice(0,80));
  } catch {
   // The request is already durable. A failing channel must not trigger a duplicate submission.
   event('error', '网页申请已保存，私聊通知暂时无法送达。', space, id);
  }
 }
 return id;
}
