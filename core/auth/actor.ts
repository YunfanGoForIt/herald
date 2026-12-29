import {db} from '../store.ts';
import {OWNER} from '../profile.mjs';
import {normalizeRole, spacesForUser, type Actor} from './guard.ts';

export function actorForUserId(userId: string): Actor | null {
 const uid = String(userId || 'owner');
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
