// Nightly upkeep: async scratch/cache sweeps, rule tidying, watch rules, disk alerts and daily brief.
import {existsSync} from 'node:fs';
import {readdir, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {db, event, getSetting, now, root, setSetting} from '../store.ts';
import {exec, kick, running, taskCreate} from './scheduler.ts';
import {available, mainHarness} from '../harness.ts';
import {grantDigest} from '../access/grants.ts';
import {queuePrivateBrief} from '../conversation/connectors.ts';
import {cacheDir, cachePool, cachePools} from './dep-cache.ts';
import {AGENT, localTime, tzOffset} from '../profile.mjs';
import {freeBytes, SESSION_FILE_MAX, SESSION_KEEP_DIRS} from './snapshot.ts';
export {runRetention} from './retention.ts';

// Keep long-term memory when reclaiming idle scratch space. Superseded generations expire after a day.
const SESSION_IDLE_DAYS = 14;
const SUPERSEDED_IDLE_DAYS = 1;
const GENERATION = /-[gr](\d+)$/;
// A shared package cache past this size is emptied at night, when no task of its pool runs.
const DEP_CACHE_MAX_BYTES = 10e9;

function generationOf(name: string) {
 let rest = name.split('~')[0];
 const gens: number[] = [];
 for (let m = rest.match(GENERATION); m; m = rest.match(GENERATION)) {
  gens.unshift(Number(m[1]));
  rest = rest.slice(0, m.index);
 }
 return {family: rest, gens};
}

function laterGeneration(a: number[], b: number[]) {
 for (let i = 0; i < Math.max(a.length, b.length); i++) {
  if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
 }
 return false;
}

// Names of the session folders a newer generation (or the busy conversation a fork branched off) has replaced.
function supersededSessions(names: string[]) {
 const newest = new Map<string, number[]>();
 for (const n of names) {
  if (n.includes('~')) continue;
  const {family, gens} = generationOf(n);
  const cur = newest.get(family);
  if (!cur || laterGeneration(gens, cur)) newest.set(family, gens);
 }
 return new Set(names.filter(n => {
  if (n.includes('~')) return true;
  const {family, gens} = generationOf(n);
  return laterGeneration(newest.get(family) || [], gens);
 }));
}

// Low priority for the deletes; ionice is Linux's (util-linux), elsewhere nice alone.
const LOW_IO = existsSync('/usr/bin/ionice') ? ['-n', '15', 'ionice', '-c3'] : ['-n', '15'];
const LIVE_STATUSES = "('queued','running','scheduled','awaiting_approval','paused')";
const SESSION_LAST_SQL = `SELECT MAX(updated) last, SUM(status IN ${LIVE_STATUSES}) live FROM tasks WHERE space_id=? AND (session_key=? OR session_key LIKE ?)`;

async function sessionScratchAsync(dir: string): Promise<string[]> {
 const entries = await readdir(dir, {withFileTypes: true});
 const scratch: string[] = [];
 for (const e of entries) {
  if (e.isDirectory() && SESSION_KEEP_DIRS.has(e.name)) continue;
  if (e.isFile()) {
   try {
    if ((await stat(join(dir, e.name))).size <= SESSION_FILE_MAX) continue;
   } catch {}
  }
  scratch.push(join(dir, e.name));
 }
 return scratch;
}

async function folderTimeAsync(dir: string): Promise<number> {
 let t = 0;
 try { t = (await stat(dir)).mtimeMs; } catch { return Date.now(); }
 const names = await readdir(dir).catch(() => [] as string[]);
 for (const n of names) {
  try { t = Math.max(t, (await stat(join(dir, n))).mtimeMs); } catch {}
 }
 return t;
}

async function newestMtime(p: string): Promise<number> {
 try {
  const st = await stat(p);
  let t = st.mtimeMs;
  if (st.isDirectory()) {
   const entries = await readdir(p);
   for (const n of entries) {
    t = Math.max(t, await newestMtime(join(p, n)));
   }
  }
  return t;
 } catch { return Date.now(); }
}

export async function sweepSessionScratch() {
 const cutoff = Date.now() - SESSION_IDLE_DAYS * 864e5;
 const supersededCutoff = Date.now() - SUPERSEDED_IDLE_DAYS * 864e5;
 const before = freeBytes().free;
 let cleaned = 0;
 const spacesDir = join(root, 'spaces');
 const spaces = await readdir(spacesDir, {withFileTypes: true}).catch(() => []);
 for (const space of spaces) {
  if (!space.isDirectory()) continue;
  const sessions = join(spacesDir, space.name, 'sessions');
  const entries = await readdir(sessions, {withFileTypes: true}).catch(() => []);
  const folders = entries.filter(s => s.isDirectory());
  if (!folders.length) continue;
  const superseded = supersededSessions(folders.map(s => s.name));
  for (const s of folders) {
   const dir = join(sessions, s.name);
   const row: any = db.prepare(SESSION_LAST_SQL).get(space.name, s.name, s.name + '~%');
   if (row?.live) continue;
   // Codex unpacked temp files are never needed across runs, regardless of session age.
   await rm(join(dir, 'codex', '.tmp'), {recursive: true, force: true}).catch(() => {});
   const last = row?.last ? Date.parse(row.last) : await folderTimeAsync(dir);
   if (last > (superseded.has(s.name) ? supersededCutoff : cutoff)) continue;
   const scratch = await sessionScratchAsync(dir).catch(() => [] as string[]);
   if (!scratch.length) continue;
   await exec('nice', [...LOW_IO, 'rm', '-rf', '--', ...scratch], {maxBuffer: 1024 * 1024});
   cleaned++;
  }
 }
 if (cleaned) event('system', `已清理 ${cleaned} 个闲置会话（旧代 ${SUPERSEDED_IDLE_DAYS} 天、其余 ${SESSION_IDLE_DAYS} 天）里的临时文件（会话记忆保留），腾出约 ${((freeBytes().free - before) / 1e9).toFixed(1)} GB`);
 return cleaned;
}

/** Remove friend workspace inbox/ entries older than maxAgeDays (never touches uploads/ or out/). */
export async function sweepGuestInbox(maxAgeDays = 14) {
 const base = join(root, 'spaces', 'guest', 'workspace');
 const users = await readdir(base, {withFileTypes: true}).catch(() => []);
 if (!users.length) return 0;
 const cutoff = Date.now() - maxAgeDays * 864e5;
 const before = freeBytes().free;
 let removed = 0;
 for (const user of users) {
  if (!user.isDirectory()) continue;
  const inbox = join(base, user.name, 'inbox');
  const entries = await readdir(inbox, {withFileTypes: true}).catch(() => []);
  for (const entry of entries) {
   const full = join(inbox, entry.name);
   if ((await newestMtime(full)) >= cutoff) continue;
   try { await rm(full, {recursive: true, force: true}); removed++; } catch {}
  }
 }
 if (removed) event('system', `已清理 ${removed} 个超过 ${maxAgeDays} 天的访客 inbox 临时文件，腾出约 ${Math.max(0, (freeBytes().free - before) / 1e9).toFixed(2)} GB`);
 return removed;
}

/** Remove idle deterministic Antigravity HOME directories older than maxAgeDays (never active tasks). */
export async function sweepAgyHomes(maxAgeDays = 14) {
 const base = join(root, 'control', 'agy-homes');
 const entries = await readdir(base, {withFileTypes: true}).catch(() => []);
 if (!entries.length) return 0;
 const cutoff = Date.now() - maxAgeDays * 864e5;
 const activeKeys = new Set([...running.values()].map((p: any) => String(p.sessionKey || p.taskId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32)).filter(Boolean));
 let removed = 0;
 for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  if ([...activeKeys].some(k => entry.name.includes(`-${k}-`))) continue;
  const full = join(base, entry.name);
  if ((await newestMtime(full)) >= cutoff) continue;
  try { await rm(full, {recursive: true, force: true}); removed++; } catch {}
 }
 if (removed) event('system', `已清理 ${removed} 个超过 ${maxAgeDays} 天的 Antigravity 会话缓存目录`);
 return removed;
}

export async function trimDepCaches() {
 for (const pool of cachePools()) {
  if ([...running.values()].some((p: any) => cachePool(p.space) === pool)) continue;
  const dir = cacheDir(pool);
  const {stdout} = await exec('du', ['-sb', dir], {maxBuffer: 1024 * 1024});
  const bytes = Number(String(stdout).split(/\s/)[0]) || 0;
  if (bytes <= DEP_CACHE_MAX_BYTES) continue;
  // Go keeps its module cache read-only; make it writable so it can go.
  await exec('chmod', ['-R', 'u+w', dir], {maxBuffer: 1024 * 1024}).catch(() => {});
  const entries = (await readdir(dir).catch(() => [] as string[])).map(n => join(dir, n));
  if (entries.length) await exec('nice', [...LOW_IO, 'rm', '-rf', '--', ...entries], {maxBuffer: 1024 * 1024});
  event('system', `共享依赖缓存（${pool}）超过 ${DEP_CACHE_MAX_BYTES / 1e9} GB（${(bytes / 1e9).toFixed(1)} GB），已清空，之后的任务按需重建`);
 }
}

const RULES_TIDY_MIN = 10;
export async function tidyRules() {
 const rules = getSetting('ownerRules', []) || [];
 if (rules.length < RULES_TIDY_MIN || !available(mainHarness())) return;
 const prompt = [`整理${'本人'}的长期规则（现有 ${rules.length} 条，上限 120）。用 owner_config action=list 看全部规则，然后：`,
  '1) 意思相同或相近、范围相同的合并成一条：rule_add 合并后的新规则，replaces 填被合并的规则编号（范围自动沿用，旧的同时删掉；保留最新的说法和日期）；',
  '2) 已被后来的规则取代、或明确写了已过期日期的，rule_remove；',
  '3) 拿不准的不动，不改变任何规则的意思，不新增原来没有的要求。',
  '不要发任何消息。最后只回一句：合并了几条、删了几条；没有要改的回「[静默]」。'].join('\n');
 await taskCreate('private', '整理长期规则', prompt, 'work', {platform: 'dashboard', background: true, internal: 'rule-tidy'}, true);
 kick();
}

// The brief as a card: counts first, then what needs him (stuck, failed, waiting for approval), the rest folded away.
const STATUS_ZH: Record<string, string> = {complete: '完成', blocked: '卡住', failed: '失败', awaiting_approval: '等批准', running: '进行中', queued: '排队', scheduled: '定时', paused: '暂停', cancelled: '取消'};
const NEEDS_OWNER = ['blocked', 'failed', 'awaiting_approval'];
const BRIEF_LINES = 12;
const BRIEF_TITLE_CHARS = 60;
const BRIEF_ERROR_CHARS = 60;
const briefItem = (t: any) => `${t.title.slice(0, BRIEF_TITLE_CHARS)}（${STATUS_ZH[t.status] || t.status}）`;

function briefCard(day: string, work: any[], granted: string) {
 const count = (xs: string[]) => work.filter(t => xs.includes(t.status)).length;
 const attention = work.filter(t => NEEDS_OWNER.includes(t.status));
 const rest = work.filter(t => !NEEDS_OWNER.includes(t.status));
 const lines = attention.slice(0, BRIEF_LINES).map(t => `- ${briefItem(t)}${t.error ? `：${t.error.replace(/\s+/g, ' ').slice(0, BRIEF_ERROR_CHARS)}` : ''}`);
 if (attention.length > BRIEF_LINES) lines.push(`- 还有 ${attention.length - BRIEF_LINES} 项没列出`);
 const fields = [
  {label: '完成', value: String(count(['complete']))},
  {label: '卡住或失败', value: String(count(['blocked', 'failed']))},
  {label: '等你批准', value: String(count(['awaiting_approval']))},
  {label: '其他', value: String(work.length - count(['complete', 'blocked', 'failed', 'awaiting_approval']))},
 ];
 return {
  title: `每日简报 · ${day.slice(5)}`, tone: 'info' as const, fields,
  lines: [...(lines.length ? ['**需要你看的**', ...lines] : ['没有卡住或等你的事。']), ...(granted ? [`**预先授权放行**：${granted}`] : [])],
  more: rest.length ? {title: `其余 ${rest.length} 项`, lines: rest.map(t => `- ${briefItem(t)}`)} : undefined,
 };
}

export function dailyBrief(day: string, saveDocFn?: (p: any, id?: string) => any) {
 const since = new Date(Date.parse(day + 'T00:00:00Z') - tzOffset() * 60e3).toISOString();
 const tasks: any[] = db.prepare('SELECT title,status,result,error,space_id,origin,mode,executor FROM tasks WHERE updated>=? ORDER BY updated').all(since) as any[];
 const work = tasks
  .filter(t => t.mode !== 'distill')
  .filter(t => {
   const o = JSON.parse(t.origin || '{}');
   if (o.test) return false;
   if (o.implicit && (t.status === 'blocked' || t.status === 'cancelled')) return false;
   return true;
  })
  .filter(t => t.executor !== 'direct' || ['blocked', 'awaiting_approval'].includes(t.status))
  .filter(t => JSON.parse(t.origin || '{}').platform === 'dashboard' || ['blocked', 'awaiting_approval'].includes(t.status) || t.mode === 'work');
 const lines = work.map(t => `- ${t.title}（${t.status}）${t.error ? `：${t.error.slice(0, 120)}` : ''}`);
 const granted = grantDigest();
 if (granted) lines.push('- ' + granted);
 const body = lines.join('\n');
 if (lines.length) {
  saveDocFn?.({spaceId: 'private', title: `每日简报 · ${day}`, body, source: `${AGENT} 任务状态记录`});
  queuePrivateBrief(`${AGENT} 每日简报 · ${day}\n${body}`, briefCard(day, work, granted));
 }
 setSetting('lastBrief', day);
}

// Watch rules: states that should not last, each told to the owner once per task (setting watchTold), never acted on beyond a nudge.
const QUIET_RUN_MS = 3 * 3600e3, LATE_WAKE_MS = 10 * 60e3, LATE_WAKE_TELL_MS = 30 * 60e3;
const iso = (ms: number) => new Date(Date.now() - ms).toISOString();

export function watchRules() {
 const told: Record<string, string> = getSetting('watchTold', {}) || {};
 const tell = (key: string, msg: string, taskId: string) => {
  if (told[key]) return;
  told[key] = now();
  event('watch', msg, null, taskId);
  queuePrivateBrief('👀 ' + msg);
 };
 for (const t of db.prepare(`SELECT t.id,t.title,t.space_id FROM tasks t WHERE t.status='running' AND t.updated<?
  AND NOT EXISTS(SELECT 1 FROM events e WHERE e.task_id=t.id AND e.created>=?) AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.task_id=t.id AND o.created>=?)
  AND NOT EXISTS(SELECT 1 FROM questions q WHERE q.task_id=t.id AND q.answer IS NULL)`).all(iso(QUIET_RUN_MS), iso(QUIET_RUN_MS), iso(QUIET_RUN_MS)) as any[])
  tell('quiet:' + t.id, `任务「${String(t.title).slice(0, 60)}」（${t.id.slice(0, 8)}，${t.space_id}）运行中但 3 小时没有任何动静，可能卡住了，请看一下（没有自动停止它）。`, t.id);
 for (const t of db.prepare("SELECT id,title,space_id,next_wake FROM tasks WHERE status='scheduled' AND next_wake<?").all(iso(LATE_WAKE_MS)) as any[]) {
  if (!told['late:' + t.id]) {
   told['late:' + t.id] = now();
   event('watch', `唤醒迟了（应在 ${t.next_wake}），重新触发调度`, t.space_id, t.id);
   kick();
   continue;
  }
  if (t.next_wake < iso(LATE_WAKE_TELL_MS)) tell('late2:' + t.id, `任务「${String(t.title).slice(0, 60)}」（${t.id.slice(0, 8)}）该在 ${localTime(new Date(t.next_wake), 16)} 唤醒，到现在还没跑，请看一下。`, t.id);
 }
 const day = iso(86400e3);
 for (const k of Object.keys(told)) if (told[k] < day) delete told[k];
 setSetting('watchTold', told);
}

export function diskWatch() {
 try {
  const {free, total} = freeBytes();
  if (free >= Math.max(15e9, total * 0.08)) return;
  const day = localTime(new Date(), 10);
  if (getSetting('diskAlert') === day) return;
  setSetting('diskAlert', day);
  const msg = `服务器磁盘只剩 ${(free / 1e9).toFixed(1)} GB（共 ${(total / 1e9).toFixed(0)} GB）。写满后 ${AGENT} 的所有任务都会失败，请尽快清理。`;
  event('error', msg);
  queuePrivateBrief(msg);
 } catch (e: any) { console.error('[diskWatch]', String(e?.message || e).slice(0, 200)); }
}
