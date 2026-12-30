// Agent's own audience-scoped long-term memory folders (MEMORY.md + notes) with taint rollback snapshots.
import {join} from 'node:path';
import {existsSync, mkdirSync, readFileSync, chownSync, cpSync, rmSync, readdirSync, statSync} from 'node:fs';
import {root, hash} from '../../store.ts';
import {fromHook, isDashboardOwner} from '../../access/who.ts';
import {origin} from './episodes.ts';

const MEMORY_UID = 10001;
const MEMORY_INDEX_MAX = 25000;
const SNAP_DAY_MS = 24 * 3600e3;

export function memoryDirFor(t: any): string | null {
 const o = origin(t);
 if (o.test || o.ownerAnswerId || t.mode === 'distill' || fromHook(o)) return null;
 if (o.implicit || !['', '[]'].includes(String(t.taint ?? ''))) return null;
 const owner = (!!o.isOwner || isDashboardOwner(o) || o.cliUser === 'owner') && (!o.chatId || !!o.isPrivate);
 const scope = owner ? 'owner'
  : o.sharedThread ? null
  : o.memberWorkspace || (o.teamUserId && o.isPrivate) ? 'member-' + hash(String(o.teamUserId || o.userId)).slice(0,20)
  : o.teamAdmission && o.isPrivate ? 'contact-' + hash(JSON.stringify([o.platform,o.appId,o.senderId])).slice(0,20)
  : o.cliUser ? 'cli-' + hash(String(o.cliUser)).slice(0, 12)
  : o.chatId && !o.isPrivate ? 'chat-' + hash(String(o.chatId)).slice(0, 12)
  : o.senderId ? 'person-' + hash(String(o.senderId)).slice(0, 12) : null;
 if (!scope) return null;
 const dir = join(root, 'spaces', t.space_id, 'agent-memory', scope);
 if (!existsSync(dir)) {
  mkdirSync(dir, {recursive: true, mode: 0o770});
  try { chownSync(dir, MEMORY_UID, MEMORY_UID); } catch {}
 }
 return dir;
}

/** MEMORY.md for harnesses that don't load it themselves. */
export function memoryIndex(dir: string | null): string {
 if (!dir) return '';
 const f = join(dir, 'MEMORY.md');
 return existsSync(f) ? readFileSync(f, 'utf8').slice(0, MEMORY_INDEX_MAX) : '';
}

const snapOf = (dir: string, taskId: string) => join(dir, '..', `.snap-${taskId}`);

export function snapshotMemory(dir: string | null, taskId: string) {
 if (!dir || dir.endsWith('/owner')) return;
 const parent = join(dir, '..');
 for (const f of readdirSync(parent)) {
  if (!f.startsWith('.snap-')) continue;
  try { if (Date.now() - statSync(join(parent, f)).mtimeMs > SNAP_DAY_MS) rmSync(join(parent, f), {recursive: true, force: true}); } catch {}
 }
 const snap = snapOf(dir, taskId);
 rmSync(snap, {recursive: true, force: true});
 cpSync(dir, snap, {recursive: true, preserveTimestamps: true});
}

function giveToHarness(dir: string) {
 try { chownSync(dir, MEMORY_UID, MEMORY_UID); } catch { return; }
 for (const f of readdirSync(dir, {withFileTypes: true})) {
  const p = join(dir, f.name);
  if (f.isDirectory()) giveToHarness(p);
  else try { chownSync(p, MEMORY_UID, MEMORY_UID); } catch {}
 }
}

/** At the end of the turn: back to the copy when the turn ended tainted, else drop the copy. */
export function settleMemory(dir: string | null, taskId: string, tainted: boolean) {
 if (!dir) return;
 const snap = snapOf(dir, taskId);
 if (!existsSync(snap)) return;
 if (tainted) {
  rmSync(dir, {recursive: true, force: true});
  cpSync(snap, dir, {recursive: true, preserveTimestamps: true});
  giveToHarness(dir);
 }
 rmSync(snap, {recursive: true, force: true});
}
