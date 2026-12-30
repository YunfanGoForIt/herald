// Web Chat threads, message formatting, main-chat filtering, and access helpers.
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {db, MAIN_WHERE, now, rotateSession, sessionGeneration} from '../../store.ts';
import {sessionBase, sessionKeyFor} from '../../conversation/chats.ts';
import {ownerInbox} from '../../broker/desk.ts';
import {IS_TEAM} from '../../profile.mjs';
import {sharedTurn, sharedResult, TEAM_SPACE} from '../../team/threads.ts';
import {type Actor, getActor, readableSpaces, requireRole, requireSpaceAccess, writableSpaces} from '../../auth/guard.ts';
import {isWebDebouncing, normalizeUserMessages} from '../chat-coalesce.ts';

export const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), {statusCode});

const SILENT_ONLY_RE = /^\s*(?:\[静默\]|【静默】|静默|NO_REPLY)\s*$/;
const SILENT_TRAIL_RE = /(?:\s*(?:\[静默\]|【静默】|NO_REPLY))+\s*$/;

export function stripSilentMarkers(raw: string): string {
 const trimmed = String(raw || '').trim();
 if (!trimmed || SILENT_ONLY_RE.test(trimmed)) return '';
 return trimmed.replace(SILENT_TRAIL_RE, '').trim();
}

export function parseOrigin(raw: any): Record<string, any> {
 try { return JSON.parse(String(raw || '{}')) || {}; } catch { return {}; }
}

export function extractUserText(row: any, origin: Record<string, any>): string {
 if (typeof origin.webUserText === 'string') return origin.webUserText.trim();
 const raw = String(row.prompt || '').trim();
 if (!raw) return String(row.title || '');
 const lines = raw.split('\n');
 const filtered = lines.filter(l => !/^\[(来源|时间|会话|消息|当前时间)/.test(l.trim()) && !/^【(来源|权限|群聊|私聊|主人)/.test(l.trim()));
 return filtered.join('\n').trim() || raw;
}

export function resolveMainSession(spaceId: string, rotate = false): {sessionKey: string; sessionBase: string} {
 try {
  const ownerDest = ownerInbox();
  if (ownerDest?.chatId) {
   const base = sessionBase(spaceId, ownerDest);
   if (rotate && base) rotateSession(base);
   const fallback = spaceId === 'private' ? 'web-main' : `web-main-${spaceId}`;
   return {sessionKey: sessionKeyFor(spaceId, ownerDest, fallback), sessionBase: base};
  }
 } catch {}
 const base = spaceId === 'private' ? 'web-main' : `web-main-${spaceId}`;
 if (rotate) rotateSession(base);
 const gen = sessionGeneration(base);
 return {sessionKey: gen > 0 ? `${base}-g${gen}` : base, sessionBase: base};
}

function ownerDmChatId(): string | null {
 try {
  const dest = ownerInbox();
  return dest?.chatId ? String(dest.chatId) : null;
 } catch {
  return null;
 }
}

type OwnerBatch = {
 questions: Map<string, any[]>;
 outbox: Map<string, any[]>;
 progress: Map<string, string>;
};

const ACTIVE_STATUSES = new Set(['queued', 'running', 'scheduled']);

// Batch-load questions, outbox entries (capped at 20 per task), and latest progress checkpoints
// in at most 3 queries instead of 3*N per-task queries when opening or switching a thread.
function loadOwnerBatch(taskIds: string[], activeTaskIds: string[]): OwnerBatch {
 const questions = new Map<string, any[]>();
 const outbox = new Map<string, any[]>();
 const progress = new Map<string, string>();
 const ids = [...new Set(taskIds.filter(Boolean))];
 if (!ids.length) return {questions, outbox, progress};
 const placeholders = ids.map(() => '?').join(',');
 for (const q of db.prepare(
  `SELECT id, task_id, body, answer, created FROM questions WHERE task_id IN (${placeholders}) ORDER BY created ASC`
 ).all(...ids) as any[]) {
  const list = questions.get(q.task_id) || [];
  list.push(q);
  questions.set(q.task_id, list);
 }
 for (const o of db.prepare(
  `SELECT id, task_id, kind, body, created, status FROM outbox WHERE task_id IN (${placeholders}) AND status!='silent' AND kind!='web_receipt' ORDER BY created ASC`
 ).all(...ids) as any[]) {
  const list = outbox.get(o.task_id) || [];
  if (list.length < 20) {
   list.push(o);
   outbox.set(o.task_id, list);
  }
 }
 const activeIds = [...new Set(activeTaskIds.filter(Boolean))];
 if (activeIds.length) {
  const aPlaceholders = activeIds.map(() => '?').join(',');
  for (const cp of db.prepare(
   `SELECT task_id, substr(text,1,600) AS text FROM checkpoints WHERE id IN (
     SELECT MAX(id) FROM checkpoints WHERE task_id IN (${aPlaceholders}) AND kind IN ('progress','note','thought','tool') GROUP BY task_id
   )`
  ).all(...activeIds) as any[]) {
   progress.set(cp.task_id, String(cp.text || ''));
  }
 }
 return {questions, outbox, progress};
}

function formatMessageRow(row: any, batch?: OwnerBatch) {
 const origin = parseOrigin(row.origin);
 const questions = batch?.questions.get(row.id) || [];
 const outbox = batch?.outbox.get(row.id) || [];
 const progress = ACTIVE_STATUSES.has(row.status) ? (batch?.progress.get(row.id) || '') : '';
 const source: 'web' | 'chat' = origin.webThread ? 'web' : (origin.platform && origin.platform !== 'dashboard' ? 'chat' : 'web');
 const cleanedResult = stripSilentMarkers(String(row.result || ''));
 const outboxTexts = outbox.map(o => stripSilentMarkers(String(o.body || ''))).filter(Boolean);
 const assistantText = cleanedResult || outboxTexts.join('\n\n');
 const isAuthResume = Boolean(origin.authAutoResume);
 const userText = isAuthResume ? '' : extractUserText(row, origin);
 const images = Array.isArray(origin.webImages)
  ? origin.webImages
   .map((img: any) => ({url: String(img?.url || ''), name: String(img?.name || '')}))
   .filter((img: any) => img.url)
  : [];
 const userMessages = normalizeUserMessages(row, origin, userText, images, isAuthResume);
 return {
  id: row.id,
  taskId: row.id,
  userId: origin.userId,
  senderName: origin.senderName || origin.userId,
  proactive: isAuthResume,
  proactiveKind: isAuthResume ? 'auth_resume' : '',
  spaceId: row.space_id,
  source,
  title: row.title,
  mode: row.mode,
  status: row.status,
  executor: row.executor || '',
  userText,
  userMessages,
  coalescedCount: userMessages.length,
  debouncing: row.status === 'queued' && isWebDebouncing(row.id),
  supersededFrom: String(origin.supersedes || ''),
  images,
  assistantText,
  progress,
  error: String(row.error || '').trim(),
  created: row.created,
  updated: row.updated,
  questions: questions.map(q => ({
   id: q.id,
   question: q.body,
   options: [] as string[],
   answer: q.answer,
   created: q.created,
  })),
  outbox: outbox.map(o => ({id: o.id, kind: o.kind, body: o.body, created: o.created})),
 };
}

function queryProactiveOwnerRows(limit: number) {
 const dmChatId = ownerDmChatId();
 return db.prepare(`
  SELECT o.id, o.task_id, o.kind, o.body, o.created,
         t.space_id AS task_space, t.title AS task_title, t.status AS task_status, t.mode AS task_mode, t.error AS task_error
  FROM outbox o
  LEFT JOIN tasks t ON t.id = o.task_id
  WHERE o.status IN ('sent', 'pending')
    AND o.kind != 'web_receipt'
    AND (t.id IS NULL OR COALESCE(json_extract(t.origin, '$.hideFromMainChat'), 0) = 0)
    AND (
      COALESCE(json_extract(o.origin, '$.privateOnly'), 0) = 1
      OR COALESCE(json_extract(o.origin, '$.ownerDM'), 0) = 1
      OR (
        COALESCE(json_extract(o.origin, '$.isPrivate'), 0) = 1
        AND (? IS NOT NULL AND json_extract(o.origin, '$.chatId') = ?)
      )
    )
    AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=o.task_id AND ${MAIN_WHERE})
  ORDER BY o.created DESC
  LIMIT ?
 `).all(dmChatId, dmChatId, limit) as any[];
}

function formatProactiveOwnerMessages(rows: any[], batch?: OwnerBatch) {
 const attachedTaskInteractive = new Set<string>();
 const out: any[] = [];
 for (const r of rows) {
  const text = stripSilentMarkers(String(r.body || ''));
  if (!text) continue;
  let questions: any[] = [];
  let status = 'complete';
  let error = '';
  if (r.task_id && !attachedTaskInteractive.has(r.task_id)) {
   attachedTaskInteractive.add(r.task_id);
   if (r.task_status === 'awaiting_approval' || r.task_status === 'blocked') {
    status = r.task_status;
    error = String(r.task_error || '').trim();
   }
   const qs = batch?.questions.get(r.task_id) || [];
   questions = qs.map(q => ({id: q.id, question: q.body, options: [] as string[], answer: q.answer, created: q.created}));
  }
  out.push({
   id: `outbox:${r.id}`,
   taskId: r.task_id || null,
   proactive: true,
   proactiveKind: String(r.kind || 'notice'),
   spaceId: r.task_space || 'private',
   source: 'chat' as const,
   title: r.task_title || '',
   mode: r.task_mode || 'notice',
   status,
   executor: '',
   userText: '',
   userMessages: [],
   coalescedCount: 0,
   debouncing: false,
   supersededFrom: '',
   images: [],
   assistantText: text,
   progress: '',
   error,
   created: r.created,
   updated: r.created,
   questions,
   outbox: [{id: r.id, kind: r.kind, body: text, created: r.created}],
  });
 }
 return out;
}

function fetchProactiveOwnerMessages(limit: number, batch?: OwnerBatch) {
 return formatProactiveOwnerMessages(queryProactiveOwnerRows(limit), batch);
}

function previewTextForTask(row: any, owner: boolean): string {
 if (!row) return '';
 const cleanRes = stripSilentMarkers(String(row.result || ''));
 if (cleanRes) return cleanRes.replace(/\s+/g, ' ').slice(0, 80);
 const out: any = owner ? db.prepare(
  "SELECT body FROM outbox WHERE task_id=? AND status!='silent' AND kind!='web_receipt' ORDER BY created DESC LIMIT 1"
 ).get(row.id) : null;
 const cleanOut = stripSilentMarkers(String(out?.body || ''));
 if (cleanOut) return cleanOut.replace(/\s+/g, ' ').slice(0, 80);
 return extractUserText(row, parseOrigin(row.origin)).replace(/\s+/g, ' ').slice(0, 80);
}

export function ensureThreadAccess(req: any, thread: any, level: 'read' | 'write' = 'read') {
 const actor = requireSpaceAccess(req, thread.space_id, level);
 if (thread.shared) {
  if (!IS_TEAM || !db.prepare(`SELECT 1 FROM spaces WHERE id=? AND ${TEAM_SPACE}`).get(thread.space_id)) {
   throw fail('该空间未开放共享对话', 403);
  }
  return actor;
 }
 if (String(thread.user_id) !== actor.userId && (level === 'write' || !actor.isOwner)) {
  throw fail('无权访问该对话', 403);
 }
 return actor;
}

// Main aggregates the owner's direct messages across spaces; even its previews are owner-only.
export function requireMainThread(req: any, level: 'read' | 'write' = 'read') {
 const actor = requireRole(req, ['owner']);
 requireSpaceAccess(req, 'private', level);
 if (readableSpaces(actor).length !== actor.spaces.length || db.prepare('SELECT id FROM spaces').all().some(row => !actor.spaces.includes(String(row.id)))) throw fail('主对话需要完整的空间权限', 403);
 return actor;
}

export function resolveChatSpace(req: any, requested?: string, level: 'read' | 'write' = 'write'): string {
 const actor = getActor(req);
 if (!actor) throw fail('请先登录', 401);
 const ids = level === 'write' ? writableSpaces(actor) : readableSpaces(actor);
 const spaceId = requested || ids.find(id => id !== 'shared' && id !== 'guest');
 if (!spaceId || !ids.includes(spaceId)) throw fail('当前账号没有可用的对话空间', 403);
 requireSpaceAccess(req, spaceId, level);
 if (!db.prepare("SELECT id FROM spaces WHERE id=? AND kind NOT IN ('shared','guest')").get(spaceId)) {
  throw fail('请选择可对话的空间', 400);
 }
 return spaceId;
}

// Match all generations/forks of this thread, scoped to its immutable space and author.
const SIDE_VISIBLE = `mode!='distill'
 AND COALESCE(json_extract(origin,'$.superseded'),0)=0
 AND COALESCE(json_extract(origin,'$.hideFromMainChat'),0)=0`;
const SIDE_WHERE = `json_extract(origin,'$.webThread')=? AND space_id=?
 AND json_extract(origin,'$.userId')=? AND coalesce(json_extract(origin,'$.sharedThread'),0)=0 AND ${SIDE_VISIBLE}`;

const SHARED_WHERE = `json_extract(origin,'$.webThread')=? AND space_id=? AND ${sharedTurn()}`;

export function sideQuery(thread: any) {
 if (thread.shared) return {where: SHARED_WHERE, params: [thread.id, thread.space_id]};
 return {where: SIDE_WHERE, params: [thread.id,thread.space_id,thread.user_id]};
}

function requireThreadManager(req: any, row: any) {
 const actor = ensureThreadAccess(req, row, 'write');
 if (!actor.isOwner && actor.userId !== row.user_id) throw fail('只有创建者或所有者可以管理共享对话',403);
}

export interface WebChatThread {
 id: string;
 isMain: boolean;
 canWrite: boolean;
 canManage: boolean;
 shared: boolean;
 pinned: boolean;
 spaceId: string;
 userId: string;
 title: string;
 running: number;
 pendingApprovals: number;
 preview: string;
 updated: string;
}

export interface WebChatMessage {
 id: string;
 taskId: string | null;
 userId?: string;
 senderName?: string;
 spaceId: string;
 mode: string;
 title: string;
 status: string;
 userText: string;
 userMessages: ReturnType<typeof normalizeUserMessages>;
 images: {url: string; name: string}[];
 assistantText: string;
 progress: string;
 error: string;
 created: string;
 updated: string;
}

export function listThreads(actor: Actor): {threads: WebChatThread[]; sharedSpaces: string[]} {
 const req = {actor};
 requireRole(req, ['owner', 'admin', 'member', 'guest']);
 const manager = actor.isOwner;
 const readable = readableSpaces(actor);
 const writable = new Set(writableSpaces(actor));
 let canSeeMain = false;
 if (manager) {
  try { requireMainThread(req); canSeeMain = true; }
  catch (err: any) { if (err.statusCode !== 403) throw err; }
 }
 const threads: WebChatThread[] = [];

 if (canSeeMain) {
  const mainLast: any = db.prepare(`SELECT id, title, result, status, updated, created, origin, prompt FROM tasks WHERE ${MAIN_WHERE} ORDER BY created DESC LIMIT 1`).get();
  const counts = db.prepare(`SELECT count(*) FILTER (WHERE status IN ('queued','running')) running,
   count(*) FILTER (WHERE status IN ('awaiting_approval','blocked')) pending
   FROM tasks WHERE status IN ('queued','running','awaiting_approval','blocked') AND ${MAIN_WHERE}`).get();
  const latestProactive = fetchProactiveOwnerMessages(1)[0];

  let mainPreview = previewTextForTask(mainLast, true);
  let mainUpdated = mainLast?.updated || now();
  if (latestProactive && (!mainLast || latestProactive.created > mainUpdated)) {
   mainPreview = latestProactive.assistantText.replace(/\s+/g, ' ').slice(0, 80);
   mainUpdated = latestProactive.created;
  }

  threads.push({
   id: 'main',
   isMain: true,
   canManage: false,
   pinned: false,
   shared: false,
   userId: actor.userId,
   canWrite: writable.has('private'),
   spaceId: 'private',
   title: '主对话',
   running: Number(counts?.running || 0),
   pendingApprovals: Number(counts?.pending || 0),
   preview: mainPreview || '直接在这里开聊，共享记忆与上下文',
   updated: mainUpdated,
  });
 }

 const sharedSpaces = IS_TEAM
  ? db.prepare(`SELECT id FROM spaces WHERE ${TEAM_SPACE}`).all().map(row => String(row.id)).filter(id => readable.includes(id)) : [];
 const rows = readable.length ? db.prepare(`SELECT * FROM web_threads
   WHERE space_id IN (${readable.map(() => '?').join(',')})
   AND ((shared=0 ${manager ? '' : 'AND user_id=?'}) OR
    (shared=1 AND space_id IN (SELECT value FROM json_each(?))))
   ORDER BY pinned DESC, updated DESC, rowid DESC LIMIT 60`)
  .all(...readable, ...(manager ? [] : [actor.userId]), JSON.stringify(sharedSpaces)) as any[] : [];

 // Reuse the bounded, indexed lookups across threads with the same visibility.
 const lookups = new Map<string, ReturnType<typeof prepareSummary>>();
 function prepareSummary(where: string, shared: boolean) {
  return {
   last: db.prepare(`SELECT id,${shared ? sharedResult : 'result'} result,prompt,origin,updated FROM tasks
    WHERE ${where} ORDER BY created DESC,rowid DESC LIMIT 1`),
   counts: db.prepare(`SELECT count(*) FILTER (WHERE status IN ('queued','running')) running,
     count(*) FILTER (WHERE status IN ('awaiting_approval','blocked')) pending
    FROM tasks WHERE status IN ('queued','running','awaiting_approval','blocked') AND ${where}`),
  };
 }
 for (const r of rows) {
  const {where,params} = sideQuery(r);
  const lookup = lookups.get(where) || prepareSummary(where, r.shared);
  lookups.set(where, lookup);
  const last = lookup.last.get(...params);
  const counts = lookup.counts.get(...params);
  const canWrite = Boolean(r.shared || actor.userId === r.user_id) && writable.has(r.space_id);
  threads.push({
   id: r.id,
   isMain: false,
   canWrite,
   canManage: canWrite && (actor.isOwner || actor.userId === r.user_id),
   shared: Boolean(r.shared),
   pinned: Boolean(r.pinned),
   spaceId: r.space_id,
   userId: r.user_id,
   title: r.title,
   running: Number(counts?.running || 0),
   pendingApprovals: Number(counts?.pending || 0),
   preview: previewTextForTask(last, actor.isOwner && !r.shared) || '空白支线会话',
   updated: last?.updated || r.updated,
  });
 }

 return {threads, sharedSpaces: sharedSpaces.filter(space => writable.has(space))};
}

export function createThread(actor: Actor, input: {spaceId?: string; title?: string; shared?: boolean}) {
 const req = {actor};
 const p = z.object({
  spaceId: z.string().optional(),
  title: z.string().trim().max(80).optional(),
  shared: z.boolean().default(false),
 }).parse(input || {});
 const spaceId = resolveChatSpace(req, p.spaceId, 'write');
 if (p.shared && (!p.spaceId || !IS_TEAM || !db.prepare(`SELECT 1 FROM spaces WHERE id=? AND ${TEAM_SPACE}`).get(spaceId))) {
  throw fail('请在团队工作空间中新建共享对话', 403);
 }
 const id = 'side-' + randomBytes(12).toString('hex');
 const ts = now();
 const title = p.title || (p.shared ? '新对话' : '新支线对话');
 const sessionKey = `web-${id}`;
 db.prepare('INSERT INTO web_threads(id, space_id, user_id, title, session_key, created, updated, shared) VALUES(?,?,?,?,?,?,?,?)')
  .run(id, spaceId, actor.userId, title, sessionKey, ts, ts, Number(p.shared));
 return {ok: true, id, spaceId, shared: p.shared, userId: actor.userId, title, sessionKey, created: ts};
}

export function updateThread(actor: Actor, id: string, input: {title?: string; pinned?: boolean}) {
 const req = {actor};
 if (id === 'main') throw fail('主对话不可重命名', 400);
 const row: any = db.prepare('SELECT * FROM web_threads WHERE id=?').get(id);
 if (!row) throw fail('会话不存在', 404);
 requireThreadManager(req, row);
 const p = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  pinned: z.boolean().optional(),
  shared: z.boolean().optional(),
  spaceId: z.string().optional(),
 }).parse(input || {});
 if (p.shared !== undefined && p.shared !== Boolean(row.shared)) throw fail('更改可见范围请新建对话',409);
 const pinned = p.pinned ?? Boolean(row.pinned);
 const title = p.title ?? String(row.title);
 const spaceId = String(row.space_id);
 if (p.spaceId && p.spaceId !== spaceId) throw fail('切换空间请新建对话', 409);
 db.prepare('UPDATE web_threads SET title=?, pinned=?, updated=? WHERE id=?').run(title, Number(pinned), now(), id);
 return {ok: true, id, title, pinned, spaceId};
}

export function deleteThread(actor: Actor, id: string) {
 const req = {actor};
 if (id === 'main') throw fail('主对话不可删除', 400);
 const row: any = db.prepare('SELECT * FROM web_threads WHERE id=?').get(id);
 if (!row) throw fail('会话不存在', 404);
 requireThreadManager(req, row);
 db.prepare('DELETE FROM web_threads WHERE id=?').run(id);
 return {ok: true};
}

export function messages(actor: Actor, id: string, count = 60): {threadId: string; messages: WebChatMessage[]} {
 const req = {actor};
 const limit = Math.max(10, Math.min(120, Math.trunc(Number(count)) || 60));
 if (id === 'main') {
  requireMainThread(req);
  const taskRows = db.prepare(
   `SELECT id, space_id, title, prompt, status, mode, executor, result, error, created, updated, origin
    FROM tasks WHERE ${MAIN_WHERE} ORDER BY created DESC LIMIT ?`
  ).all(limit) as any[];
  const proactiveRows = queryProactiveOwnerRows(limit);
  const batch = loadOwnerBatch(
   [...taskRows.map(r => String(r.id)), ...proactiveRows.map(r => String(r.task_id || ''))],
   taskRows.filter(r => ACTIVE_STATUSES.has(r.status)).map(r => String(r.id)),
  );
  const taskMsgs = taskRows.map(row => formatMessageRow(row, batch));
  const proactiveMsgs = formatProactiveOwnerMessages(proactiveRows, batch);
  const merged = [...taskMsgs, ...proactiveMsgs]
   .sort((a, b) => String(a.created).localeCompare(String(b.created)))
   .slice(-limit);
  return {threadId: id, messages: merged};
 }
 const thread: any = db.prepare('SELECT * FROM web_threads WHERE id=?').get(id);
 if (!thread) throw fail('会话不存在', 404);
 ensureThreadAccess(req, thread, 'read');
 const {where,params} = sideQuery(thread);
 const fields = thread.shared
  ? `json_extract(origin,'$.webUserText') prompt,'' executor,${sharedResult} result,'' error`
  : 'prompt,executor,result,error';
 const rows = db.prepare(
  `SELECT id, space_id, title, status, mode, created, updated, origin, ${fields}
   FROM tasks WHERE ${where} ORDER BY created DESC, rowid DESC LIMIT ?`
 ).all(...params, limit) as any[];
 rows.reverse();
 const batch = actor.isOwner && !thread.shared
  ? loadOwnerBatch(
    rows.map(r => String(r.id)),
    rows.filter(r => ACTIVE_STATUSES.has(r.status)).map(r => String(r.id)),
   )
  : undefined;
 return {threadId: id, messages: rows.map(row => formatMessageRow(row, batch))};
}

export function registerThreadRoutes(app: FastifyInstance) {
 const actor = (req: any) => {
  const user = getActor(req);
  if (!user) throw fail('请先登录',401);
  return user;
 };
 app.get('/api/chat/threads', async (req: any) => listThreads(actor(req)));
 app.post('/api/chat/threads', async (req: any) => createThread(actor(req),req.body));
 app.patch('/api/chat/threads/:id', async (req: any) => updateThread(actor(req),req.params.id,req.body));
 app.delete('/api/chat/threads/:id', async (req: any) => deleteThread(actor(req),req.params.id));
 app.get('/api/chat/threads/:id/messages', async (req: any) => messages(actor(req),req.params.id,req.query?.limit));
}
