import {t as tr, localeForSpace} from '../i18n/server.ts';
// Schedule idle maintenance while the previous model's prompt cache is still warm.
import {collabSettings, db, event, getSetting, setSetting} from '../store.ts';
import {running, spaceInit} from './scheduler.ts';
import {available, canRunTasks, harnessOf} from '../harness.ts';
import {backgroundFor} from '../../prompts/tasks.mjs';
import {distill, idleWindow} from './distill.ts';

const SQL_IDLE_SESSIONS = "SELECT session_key key,space_id space,MAX(updated) last FROM tasks WHERE session_key IS NOT NULL AND executor!='' AND mode!='distill' GROUP BY session_key HAVING last BETWEEN ? AND ?";
const SQL_SESSION_OPEN_TASK = "SELECT id FROM tasks WHERE session_key=? AND status IN ('queued','scheduled','running','awaiting_approval')";
const SQL_LATEST_USAGE = "SELECT usage,mode FROM tasks WHERE session_key=? AND usage IS NOT NULL ORDER BY updated DESC LIMIT 1";
const SQL_DISTILLED_AFTER = "SELECT id FROM tasks WHERE session_key=? AND mode='distill' AND status='complete' AND updated>?";

// A session is busy while a process runs it or it has a task still open.
function sessionBusy(sessionKey: string) {
 return [...running.values()].some((p: any) => p.sessionKey === sessionKey)
  || db.prepare(SQL_SESSION_OPEN_TASK).get(sessionKey);
}

export async function idleCompaction() {
 // Knowledge distillation runs for every harness's idle conversations; compaction (the harness summarising its own
 // session) only for harnesses that can, while they are available.
 const st = collabSettings();
 if (!st.compactMinutes || !canRunTasks()) return;
 // A full house no longer skips the window: the distill pass queues (the scheduler starts it when a slot frees);
 // only the compaction itself, which runs here and now, waits for a free slot.
 const busy = running.size >= st.maxParallel || [...running.keys()].some(k => k.startsWith('compact:'));
 const done = getSetting('compacted', {});
 const runs = getSetting('sessionRuns', {}) || {};
 const lo = new Date(Date.now() - (st.compactMinutes + 8) * 60000).toISOString();
 const hi = new Date().toISOString();
 for (const r of db.prepare(SQL_IDLE_SESSIONS).all(lo, hi) as any[]) {
  if (done[r.key] === r.last || sessionBusy(r.key)) continue;
  const window = idleWindow(r.key, r.space, r.last, runs[r.key] || null);
  const {executor: lastExec, warm, ageMs, compactBy} = window;
  if (!warm || ageMs < Math.min(st.compactMinutes * 60000, compactBy)) continue;
  // Before the summary replaces the conversation, the same session writes what is worth keeping into the knowledge library.
  // Don't starve other idle sessions out of their warm cache window while one distill is queued or running.
  if (await distill(r.key, r.space, r.last, window)) continue;
  if (busy) return;
  const h = harnessOf(lastExec);
  if (r.key.includes('~') || !h?.compact || !available(h.id)) {
   done[r.key] = r.last;
   setSetting('compacted', done);
   continue;
  }
  const latest: any = db.prepare(SQL_LATEST_USAGE).get(r.key);
  const ctx = Number(latest && JSON.parse(latest.usage).contextTokens) || 0;
  done[r.key] = r.last;
  setSetting('compacted', done);
  if (ctx < st.compactMinTokens) continue;
  // Keep the conversation warm after distillation. A later cold, large session can rotate.
  if (db.prepare(SQL_DISTILLED_AFTER).get(r.key, r.last)) continue;
  const p: any = h.compact({
   sessionKey: r.key,
   space: r.space,
   mode: latest?.mode || 'qa',
   instructions: backgroundFor(localeForSpace(r.space)).compactInstructions,
   maxOutputTokens: st.maxOutputTokens,
   onDone: (ok: boolean) => {
    running.delete('compact:' + r.key);
    event('progress', ok ? tr("Compacted approximately {first}k tokens into a summary while idle.", "闲时压缩会话上下文：约 {first}k token 已整理为摘要", {first: Math.round(ctx / 1000)}) : tr("Idle compaction did not finish. The original session is intact.", "闲时压缩未完成，保留原会话"), r.space);
    void spaceInit(r.space).catch(() => {});
   },
  });
  Object.assign(p, {executor: h.id, sessionKey: r.key, space: r.space, background: true});
  running.set('compact:' + r.key, p);
  return;
 }
}
