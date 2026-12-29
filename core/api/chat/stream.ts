// Web Chat presence heartbeat and per-thread SSE stream routes.
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {db, listeners} from '../../store.ts';
import {getActor} from '../../auth/guard.ts';
import {recordWebPresence, sseClientConnected, sseClientDisconnected, webPresenceStatus} from '../presence.ts';
import {ensureThreadAccess, fail, requireMainThread} from './threads.ts';

const RELEVANT_EVENTS = new Set(['task', 'chat', 'running', 'scheduled', 'progress', 'complete', 'blocked', 'question', 'answer', 'approval', 'error']);

export function registerStreamRoutes(app: FastifyInstance) {
 app.post('/api/chat/presence', async (req) => {
  const p = z.object({
   clientId: z.string().trim().min(1).max(80).default('default'),
   active: z.boolean(),
   view: z.string().max(40).optional(),
   threadId: z.string().max(80).optional(),
  }).parse(req.body || {});
  if (!getActor(req)?.isOwner) return {ok: true, ignored: true};
  recordWebPresence(p);
  return {ok: true, ...webPresenceStatus()};
 });

 app.get('/api/chat/threads/:id/stream', async (req: any, reply: any) => {
  const id = String(req.params?.id || 'main');
  let thread: any;
  if (id === 'main') {
   requireMainThread(req);
  } else {
   thread = db.prepare('SELECT * FROM web_threads WHERE id=?').get(id);
   if (!thread) throw fail('会话不存在', 404);
   ensureThreadAccess(req, thread, 'read');
  }
  reply.hijack();
  reply.raw.writeHead(200, {
   'Content-Type': 'text/event-stream; charset=utf-8',
   'Cache-Control': 'no-cache, no-transform',
   Connection: 'keep-alive',
   'X-Accel-Buffering': 'no',
  });
  reply.raw.flushHeaders?.();
  const safeWrite = (chunk: string) => {
   try { if (!reply.raw.writableEnded) reply.raw.write(chunk); } catch {}
  };
  safeWrite('retry: 5000\n: connected\n\n');
  const send = (kinds: string[]) => safeWrite(`event: update\ndata: ${JSON.stringify({threadId: id, kinds})}\n\n`);
  const kinds = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  const related = thread && db.prepare(`SELECT 1 FROM tasks WHERE id=? AND space_id=?
    AND json_extract(origin,'$.webThread')=? AND json_extract(origin,'$.userId')=?`);
  const notify = (kind: string, space?: string | null, taskId?: string | null) => {
   if (!RELEVANT_EVENTS.has(kind)) return;
   if (thread && ((space && space !== thread.space_id) || !taskId ||
    !related.get(taskId, thread.space_id, id, thread.user_id))) return;
   kinds.add(kind);
   timer ??= setTimeout(() => { timer = null; send([...kinds]); kinds.clear(); }, 400);
  };
  listeners.add(notify);
  sseClientConnected();
  send([]);
  const heartbeat = setInterval(() => safeWrite(': heartbeat\n\n'), 15000);
  let closed = false;
  req.raw.on('close', () => {
   if (closed) return;
   closed = true;
   clearInterval(heartbeat);
   if (timer) clearTimeout(timer);
   listeners.delete(notify);
   sseClientDisconnected();
  });
 });
}
