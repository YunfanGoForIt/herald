// Web Chat threads, message formatting, main-chat filtering, and access helpers.
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {db, now, rotateSession, sessionGeneration} from '../../store.ts';
import {sessionBase, sessionKeyFor} from '../../conversation/chats.ts';
import {ownerInbox} from '../../broker/desk.ts';
import {getActor, readableSpaces, requireRole, requireSpaceAccess, writableSpaces} from '../../auth/guard.ts';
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

export const MAIN_WHERE = `
 mode != 'distill'
 AND COALESCE(json_extract(origin, '$.background'), 0) = 0
 AND COALESCE(json_extract(origin, '$.hideFromMainChat'), 0) = 0
 AND COALESCE(json_extract(origin, '$.superseded'), 0) = 0
 AND json_extract(origin, '$.internal') IS NULL
 AND (
  json_extract(origin, '$.webThread') = 'main'
  OR (
   json_extract(origin, '$.webThread') IS NULL
   AND COALESCE(json_extract(origin, '$.isOwner'), 0) = 1
   AND (
    COALESCE(json_extract(origin, '$.isPrivate'), 0) = 1
    OR COALESCE(json_extract(origin, '$.ownerDM'), 0) = 1
    OR COALESCE(json_extract(origin, '$.privateOnly'), 0) = 1
   )
  )
 )
`;

// One set of prepared lookups per page, never materializing other tasks' transcripts.
function ownerLookups() {
 return {
  questions: db.prepare('SELECT id, body, answer, created FROM questions WHERE task_id=? ORDER BY created ASC'),
  outbox: db.prepare("SELECT id, kind, body, created, status FROM outbox WHERE task_id=? AND status!='silent' AND kind!='web_receipt' ORDER BY created ASC LIMIT 20"),
  progress: db.prepare("SELECT substr(text,1,600) AS text FROM checkpoints WHERE task_id=? AND kind IN ('progress','note','thought','tool') ORDER BY id DESC LIMIT 1"),
 };
}

function formatMessageRow(row: any, lookups?: ReturnType<typeof ownerLookups>) {
 const origin = parseOrigin(row.origin);
 const questions = lookups?.questions.all(row.id) || [];
 const outbox = lookups?.outbox.all(row.id) || [];
 const progress = ['queued', 'running', 'scheduled'].includes(row.status)
  ? String(lookups?.progress.get(row.id)?.text || '') : '';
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

function fetchProactiveOwnerMessages(limit: number, lookups?: ReturnType<typeof ownerLookups>) {
 const dmChatId = ownerDmChatId();
 const rows = db.prepare(`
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
   const qs = lookups?.questions.all(r.task_id) || [];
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
 if (String(thread.user_id) !== actor.userId && (level === 'write' || !actor.isOwner)) {
  throw fail('无权访问该对话', 403);
 }
 return actor;
}

// Main aggregates the owner's direct messages across spaces; even its previews are owner-only.
export function requireMainThread(req: any, level: 'read' | 'write' = 'read') {
 const actor = requireRole(req, ['owner']);
 requireSpaceAccess(req, 'private', level);
 if (readableSpaces(actor).length !== actor.spaces.length) throw fail('主对话需要完整的空间权限', 403);
 return actor;
}

export function resolveChatSpace(req: any, requested?: string, level: 'read' | 'write' = 'write'): string {
 const actor = getActor(req);
 if (!actor) throw fail('请先登录', 401);
 const ids = level === 'write' ? writableSpaces(actor) : readableSpaces(actor);
 const spaceId = requested || ids.find(id => id !== 'shared' && id !== 'guest');
 if (!spaceId) throw fail('当前账号没有可用的对话空间', 403);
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
 AND json_extract(origin,'$.userId')=? AND ${SIDE_VISIBLE}`;

export function registerThreadRoutes(app: FastifyInstance) {
 app.get('/api/chat/threads', async (req: any) => {
  const actor = requireRole(req, ['owner', 'admin', 'member', 'guest']);
  const manager = actor.isOwner;
  const readable = readableSpaces(actor);
  const writable = new Set(writableSpaces(actor));
  let canSeeMain = false;
  if (manager) {
   try { requireMainThread(req); canSeeMain = true; }
   catch (err: any) { if (err.statusCode !== 403) throw err; }
  }
  const threads: any[] = [];

  if (canSeeMain) {
   const mainLast: any = db.prepare(`SELECT id, title, result, status, updated, created, origin, prompt FROM tasks WHERE ${MAIN_WHERE} ORDER BY created DESC LIMIT 1`).get();
   const mainRunning = Number((db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE ${MAIN_WHERE} AND status IN ('queued','running')`).get() as any)?.c || 0);
   const mainApprovals = Number((db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE ${MAIN_WHERE} AND status IN ('awaiting_approval','blocked')`).get() as any)?.c || 0);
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
    canWrite: writable.has('private'),
    spaceId: 'private',
    title: '主对话',
    running: mainRunning,
    pendingApprovals: mainApprovals,
    preview: mainPreview || '直接在这里开聊，共享记忆与上下文',
    updated: mainUpdated,
   });
  }

  const rows = readable.length ? db.prepare(`SELECT * FROM web_threads
    WHERE space_id IN (${readable.map(() => '?').join(',')}) ${manager ? '' : 'AND user_id=?'}
    ORDER BY updated DESC LIMIT 60`).all(...readable, ...(manager ? [] : [actor.userId])) as any[] : [];

  // Count only active tasks once. Each preview then needs one indexed latest-row lookup.
  const active = new Map<string, {running: number; pending: number}>();
  if (rows.length) {
   const counts = db.prepare(`SELECT json_extract(origin,'$.webThread') AS thread,
     space_id, json_extract(origin,'$.userId') AS author,
     count(*) FILTER (WHERE status IN ('queued','running')) running,
     count(*) FILTER (WHERE status IN ('awaiting_approval','blocked')) pending
    FROM tasks WHERE status IN ('queued','running','awaiting_approval','blocked')
     AND json_extract(origin,'$.webThread') IS NOT NULL AND ${SIDE_VISIBLE}
    GROUP BY thread, space_id, author`).all() as any[];
   for (const c of counts) active.set(JSON.stringify([c.thread, c.space_id, c.author]), c);
  }
  const latest = db.prepare(`SELECT id,result,prompt,origin,updated FROM tasks
   WHERE ${SIDE_WHERE} ORDER BY created DESC, id DESC LIMIT 1`);
  for (const r of rows) {
   const last: any = latest.get(r.id, r.space_id, r.user_id);
   const counts = active.get(JSON.stringify([r.id, r.space_id, r.user_id]));
   threads.push({
    id: r.id,
    isMain: false,
    canWrite: actor.userId === r.user_id && writable.has(r.space_id),
    spaceId: r.space_id,
    userId: r.user_id,
    title: r.title,
    running: counts?.running || 0,
    pendingApprovals: counts?.pending || 0,
    preview: previewTextForTask(last, actor.isOwner) || '空白支线会话',
    updated: last?.updated || r.updated,
   });
  }

  return {threads};
 });

 app.post('/api/chat/threads', async (req: any) => {
  const p = z.object({
   spaceId: z.string().optional(),
   title: z.string().trim().max(80).optional(),
  }).parse(req.body || {});
  const spaceId = resolveChatSpace(req, p.spaceId, 'write');
  const actor = getActor(req);
  const id = 'side-' + randomBytes(5).toString('hex');
  const ts = now();
  const title = p.title || '新支线对话';
  const sessionKey = `web-${id}`;
  db.prepare('INSERT INTO web_threads(id, space_id, user_id, title, session_key, created, updated) VALUES(?,?,?,?,?,?,?)')
   .run(id, spaceId, actor?.userId || 'owner', title, sessionKey, ts, ts);
  return {ok: true, id, spaceId, userId: actor?.userId || 'owner', title, sessionKey, created: ts};
 });

 app.patch('/api/chat/threads/:id', async (req: any) => {
  const id = String(req.params?.id || '');
  if (id === 'main') throw fail('主对话不可重命名', 400);
  const row: any = db.prepare('SELECT * FROM web_threads WHERE id=?').get(id);
  if (!row) throw fail('会话不存在', 404);
  ensureThreadAccess(req, row, 'write');
  const p = z.object({
   title: z.string().trim().min(1).max(80).optional(),
   spaceId: z.string().optional(),
  }).parse(req.body || {});
  const title = p.title ?? row.title;
  const spaceId = String(row.space_id);
  if (p.spaceId && p.spaceId !== spaceId) throw fail('切换空间请新建对话', 409);
  db.prepare('UPDATE web_threads SET title=?, updated=? WHERE id=?').run(title, now(), id);
  return {ok: true, id, title, spaceId};
 });

 app.delete('/api/chat/threads/:id', async (req: any) => {
  const id = String(req.params?.id || '');
  if (id === 'main') throw fail('主对话不可删除', 400);
  const row: any = db.prepare('SELECT * FROM web_threads WHERE id=?').get(id);
  if (!row) throw fail('会话不存在', 404);
  ensureThreadAccess(req, row, 'write');
  db.prepare('DELETE FROM web_threads WHERE id=?').run(id);
  return {ok: true};
 });

 app.get('/api/chat/threads/:id/messages', async (req: any) => {
  const id = String(req.params?.id || 'main');
  const limit = Math.max(10, Math.min(120, Number(req.query?.limit || 60)));
  if (id === 'main') {
   requireMainThread(req);
   const taskRows = db.prepare(
    `SELECT id, space_id, title, prompt, status, mode, executor, result, error, created, updated, origin
     FROM tasks WHERE ${MAIN_WHERE} ORDER BY created DESC LIMIT ?`
   ).all(limit) as any[];
   const lookups = ownerLookups();
   const taskMsgs = taskRows.map(row => formatMessageRow(row, lookups));
   const proactiveMsgs = fetchProactiveOwnerMessages(limit, lookups);
   const merged = [...taskMsgs, ...proactiveMsgs]
    .sort((a, b) => String(a.created).localeCompare(String(b.created)))
    .slice(-limit);
   return {threadId: id, messages: merged};
  }
  const thread: any = db.prepare('SELECT * FROM web_threads WHERE id=?').get(id);
  if (!thread) throw fail('会话不存在', 404);
  const actor = ensureThreadAccess(req, thread, 'read');
  const rows = db.prepare(
   `SELECT id, space_id, title, prompt, status, mode, executor, result, error, created, updated, origin
    FROM tasks
    WHERE ${SIDE_WHERE}
    ORDER BY created DESC, id DESC LIMIT ?`
  ).all(id, thread.space_id, thread.user_id, limit) as any[];
  rows.reverse();
  const lookups = actor.isOwner ? ownerLookups() : undefined;
  return {threadId: id, messages: rows.map(row => formatMessageRow(row, lookups))};
 });
}
