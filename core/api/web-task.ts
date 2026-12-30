// Both dashboard entry points share the same admission and private approval notice.
// Never forward the full Web prompt or image references to an external channel.
import type {Actor} from '../auth/guard.ts';
import {announceRequest} from '../broker/inbox.ts';
import {IS_TEAM} from '../profile.mjs';
import {teamPolicy} from '../team/policy.ts';
import {db, event} from '../store.ts';
import {taskCreate} from '../tasks/scheduler.ts';

export function awaitingApproval(id: string) {
 return db.prepare('SELECT status FROM tasks WHERE id=?').get(id)?.status === 'awaiting_approval';
}

export async function createDashboardTask(actor: Actor, space: string, title: string, prompt: string,
 mode: string, context: Record<string, unknown> = {}, sessionKey?: string) {
 // A shared turn is always scoped to its team. Even the owner's own contribution
 // must not attach the owner's private workspace, providers or personal skills.
 const shared = context.sharedThread === true;
 const owner = actor.isOwner && !shared;
 const delegated = !owner && (actor.isOwner || teamPolicy(space).web === 'delegated');
 const origin = {
  ...context, platform: owner ? 'dashboard' : 'web', userId:actor.userId, isOwner:owner,
  ...(shared ? {ownerSubmitted:actor.isOwner, isPrivate:false, ownerDM:false, configSpace:space} : {}),
  ...(delegated ? {delegated:true} : {}),
  ...(IS_TEAM && !owner && !shared ? {memberWorkspace:true} : {}),
 };
 const admitted = owner || delegated;
 const id = await taskCreate(space, title, prompt, mode, origin, admitted, sessionKey);
 if (!admitted) {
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
