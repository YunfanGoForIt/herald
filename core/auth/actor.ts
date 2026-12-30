import {db} from '../store.ts';
import {OWNER} from '../profile.mjs';
import {normalizeRole, spacesForUser, type Actor} from './guard.ts';

export function actorForUserId(userId: string): Actor | null {
 if (!userId) return null;
 const uid = String(userId);
 const row: any = db.prepare('SELECT id, username, display_name, role, status FROM users WHERE id=?').get(uid);
 if (row) {
  if (row.status && row.status !== 'active') return null;
  const role = normalizeRole(row.role);
  return {
   userId: String(row.id),
   displayName: String(row.display_name || row.username || uid),
   role,
   spaces: spacesForUser(String(row.id), role),
   isOwner: role === 'owner',
  };
 }
 // Legacy single-admin DBs may not have an `owner` row in `users` yet.
 if (uid === 'owner') {
  return {
   userId: 'owner',
   displayName: OWNER || 'owner',
   role: 'owner',
   spaces: spacesForUser('owner', 'owner'),
   isOwner: true,
  };
 }
 return null;
}

/** A retained SDK identity can lose access, never gain spaces from an earlier narrower view. */
export function refreshActor(actor: Actor): Actor {
 if (!actor?.userId) throw Object.assign(new Error('请先登录'),{statusCode:401});
 const live = actorForUserId(actor.userId);
 if (!live || live.role !== actor.role) {
  throw Object.assign(new Error('账号或权限已变更，请重新登录'),{statusCode:403});
 }
 const granted = new Set(actor.spaces);
 live.spaces = live.spaces.filter(id => granted.has(id));
 return live;
}
