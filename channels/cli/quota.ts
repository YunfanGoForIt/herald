// Admission counts materialised bytes once via du and reserves only the part still to arrive.
// After an idle timeout or restart the next chunk must pass admission again.
import {GB, duBytes, fail} from './accounts.ts';

const uploadLocks = new Map<string, Promise<void>>();
export async function withUploadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
 const prev = uploadLocks.get(key) || Promise.resolve();
 let release!: () => void;
 const next = new Promise<void>(r => { release = r; });
 const chain = prev.then(() => next, () => next);
 uploadLocks.set(key, chain);
 await prev.catch(() => {});
 try {
  return await fn();
 } finally {
  release();
  if (uploadLocks.get(key) === chain) uploadLocks.delete(key);
 }
}

const IDLE_MS = 5 * 60_000;
type Reservation = {offset: number; total: number; cap: number; timer: NodeJS.Timeout};
const pending = new Map<string, Map<string, Reservation>>();

export function releaseUpload(base: string, rel: string, recursive = false) {
 const items = pending.get(base);
 if (!items) return;
 for (const [file, entry] of items) {
  if (file !== rel && !(recursive && file.startsWith(rel + '/'))) continue;
  clearTimeout(entry.timer);
  items.delete(file);
 }
 if (!items.size) pending.delete(base);
}

export function withQuotaLock<T>(base: string, fn: () => Promise<T>) {
 return withUploadLock('quota:' + base, fn);
}

/** Called inside the workspace lock. A usage probe may span awaits, writes may not. */
export async function committedBytes(base: string, replacing?: string) {
 let bytes = await duBytes(base, 30000, true);
 for (const [file, entry] of pending.get(base) || []) {
  if (file !== replacing) bytes += entry.total - entry.offset;
 }
 return bytes;
}

export async function writeWithinQuota(base: string, rel: string, offset: number, total: number, cap: number, write: () => number) {
 return withQuotaLock(base, async () => {
  const prev = pending.get(base)?.get(rel);
  if (!prev || prev.offset !== offset || prev.total !== total || prev.cap !== cap) {
   // A previously accepted suffix is replaced, never counted twice.
   const used = await committedBytes(base, rel);
   const needed = total - offset;
   if (used + needed > cap) {
    throw fail(`Not enough space: workspace uses or reserves ${(used / GB).toFixed(1)} GB of ${cap / GB} GB; this file needs ${(needed / GB).toFixed(2)} GB. Delete something with herald rm first.`, 507);
   }
  }
  releaseUpload(base, rel);
  const size = write();
  if (size < total) {
   const items = pending.get(base) || new Map<string, Reservation>();
   const timer = setTimeout(() => releaseUpload(base, rel), IDLE_MS);
   timer.unref();
   items.set(rel, {offset: size, total, cap, timer});
   pending.set(base, items);
  }
  return size;
 });
}
