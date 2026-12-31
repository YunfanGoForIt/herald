import {profile} from '../profile.mjs';
// Dashboard API: Live updates (SSE) and the dashboard state: scenes, connections, tasks, events, documents, settings.
import {readdirSync, existsSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {db, root, credential, getSetting, now, monthStart, listeners, listSpaces, collabSettings, type Connector} from '../store.ts';
import {tokenStats} from '../conversation/collab.ts';
import {skillCatalog} from '../knowledge/skills.ts';
import {harnessDashboard} from '../harness.ts';
import {allChannels, channelOf} from '../channel.ts';
import {TZ} from '../profile.mjs';
import {connectorOf, extensionState, runtimeFacts} from '../extensions.ts';
import {enabledMcpCount} from '../container/mcp.ts';
import {isSupervisor} from '../access/index.ts';
import {requireRole, readableSpaces, writableSpaces, taskVisibility} from '../auth/guard.ts';
import {sseClientConnected, sseClientDisconnected} from './presence.ts';

import type {FastifyInstance} from 'fastify';

import {TASK_CATEGORY, TASK_FIELDS, taskHistory} from '../team/tasks.ts';
import {workspaceLanguages} from './languages.ts';
import {getLocale,t} from '../i18n/context.ts';
import {systemMessage} from '../i18n/errors.ts';
import {webAdmissions} from '../team/policy.ts';

const startedAt = now();
let larkVersion: string | null = null;
try {
 execFile('lark-cli', ['--version'], {timeout: 4000, encoding: 'utf8'}, (err, stdout) => {
  if (!err && stdout) larkVersion = stdout.trim().split('\n')[0].slice(0, 60) || null;
 }).on('error', () => { larkVersion = null; });
} catch { larkVersion = null; }
const META_CACHE_TTL_MS = 10000;
const metadata = new Map<string, {at:number; key:string; value:any}>();
const invalidateMeta = (kind: string) => {
 if (kind === 'config' || kind === 'system' || kind === 'connection') metadata.clear();
};

export function stateRoutes(app: FastifyInstance) {
 listeners.add(invalidateMeta);
// ---------------------------------------------------------------------------------------------
// Live updates: one SSE stream; events are coalesced so a burst triggers one dashboard refresh
// ---------------------------------------------------------------------------------------------

app.get('/api/events', async (req, reply) => {
 const actor = requireRole(req, ['owner', 'admin', 'member', 'guest']);
 const visible = taskVisibility(actor, 't');
 const related = visible.sql === '1' ? null : db.prepare(`SELECT 1 FROM tasks t WHERE t.id=? AND ${visible.sql}`);
 const spaces = new Set(readableSpaces(actor));
 reply.hijack();
 reply.raw.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'});
 const send = (kinds: string[]) => reply.raw.write(`event: update\ndata: ${JSON.stringify({kinds})}\n\n`);
 const kinds = new Set<string>();
 let timer: NodeJS.Timeout | null = null;
 const notify = (kind: string, space?: string | null, taskId?: string | null) => {
  if (related) {
   if (space && !spaces.has(space)) return;
   if (taskId ? !related.get(taskId, ...visible.params) : !(kind === 'knowledge' && (!space ? spaces.has('shared') : spaces.has(space)))) return;
   if (!actor.isOwner && (kind === 'question' || kind === 'answer')) return;
  }
  kinds.add(kind);
  timer ??= setTimeout(() => { timer = null; send([...kinds]); kinds.clear(); }, 1500);
 };
 listeners.add(notify);
 sseClientConnected();
 send([]);
 const heartbeat = setInterval(() => reply.raw.write(': heartbeat\n\n'), 20000);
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

// ---------------------------------------------------------------------------------------------
// Dashboard state
// ---------------------------------------------------------------------------------------------

type ConnectionInfo = {configured: boolean, enabled: boolean, updated?: string, status: 'ok' | 'needs_action' | 'off', detail?: string, [extra: string]: any};

/** One line per connector of each scene, computed server-side so the dashboard never handles credential rows. */
function connectionSummary(spaces: ReturnType<typeof listSpaces>) {
 const updated = new Map((db.prepare('SELECT space_id,kind,updated FROM credentials').all() as any[]).map(r => [`${r.space_id}:${r.kind}`, r.updated]));
 const live = getSetting('connections', {}) || {};

 function summarize(space: string, connector: Connector): ConnectionInfo {
  // A channel's card (channels/<id>/channel.ts card()): the same shape for every platform.
  const ch = channelOf(connector);
  if (ch) {
   const c = credential(space, ch.id), message: string | undefined = live[`${space}:${connector}`]?.message, k = ch.card(c, message);
   if (!k.configured) return {configured: false, enabled: false, status: 'off', detail: k.unconfigured || t('Not configured','未配置')};
   // start() threw (core/conversation/connectors.ts): the connection is down until a start succeeds.
   if (c.enabled && live[`${space}:${connector}`]?.down) return {configured: true, enabled: true, updated: updated.get(`${space}:${connector}`), status: 'needs_action',
    detail: message || t('Connection failed to start','连接启动失败'), checked: live[`${space}:${connector}`]?.updated, appId: c.appId, supervisor: isSupervisor(space, connector, c.appId)};
   return {configured: true, enabled: !!c.enabled, updated: updated.get(`${space}:${connector}`), status: !c.enabled ? 'off' : k.problem ? 'needs_action' : 'ok',
    detail: !c.enabled ? t('Disabled','已停用') : k.problem || message || k.idle || t('Enabled','已启用'), checked: live[`${space}:${connector}`]?.updated, appId: c.appId, supervisor: isSupervisor(space, connector, c.appId)};
  }
  switch (connector) {
   case 'gitlab': {
    const c = credential(space, 'gitlab');
    if (!c) return {configured: false, enabled: false, status: 'off', detail: t('Not configured','未配置')};
    let host = c.baseUrl;
    try { host = new URL(c.baseUrl).host; } catch {}
    return {configured: true, enabled: !!c.enabled, updated: updated.get(`${space}:gitlab`), status: c.enabled ? 'ok' : 'off',
     detail: c.enabled ? `${host}${c.proxy ? t(' · via proxy',' · 经代理') : ''}` : t('Disabled','已停用')};
   }
   default: {
    // An extension's or a harness's card: its own status ({configured, enabled, status, detail, …}) plus the label to show.
    const x = connectorOf(connector);
    if (!x) return {configured: false, enabled: false, status: 'off', detail: t('Not loaded','未加载')};
    return {configured: false, enabled: false, status: 'off', ...x.status(space), label: x.label};
   }
  }
 }

 const out: Record<string, Partial<Record<Connector, ConnectionInfo>>> = {};
 for (const s of spaces) {
  out[s.id] = {};
  for (const connector of s.connectors) {
   try { out[s.id][connector] = summarize(s.id, connector); }
   catch { out[s.id][connector] = {configured: true, enabled: false, status: 'needs_action', detail: t('Unable to read credentials','凭据无法读取')}; }
  }
 }
 return out;
}

// Token totals parse the usage JSON of every task in the month; a minute of staleness is fine.
let tokenCache: {at: number, value: any} | null = null;
function claudeTokens() {
 if (!tokenCache || Date.now() - tokenCache.at > 60000) {
  tokenCache = {at: Date.now(), value: {day: tokenStats(new Date(Date.now() - 86400e3).toISOString()), month: tokenStats(monthStart())}};
 }
 return tokenCache.value;
}

// A bounded home feed is not a history index. Apply filters and visibility before
// taking a page, using both ordering columns to avoid skipping identical timestamps.
app.get('/api/tasks', async req => {
 const actor = requireRole(req, ['owner', 'admin', 'member', 'guest']);
 return taskHistory(actor,req.query);
});

app.get('/api/state', async (req: any) => {
 const actor = requireRole(req, ['owner', 'admin', 'member', 'guest']);
 const allowed = readableSpaces(actor);
 const allowedSet = new Set(allowed);
 const allSpaces = listSpaces();
 const restricted = (actor.role !== 'owner' && actor.role !== 'admin') || allSpaces.some(s => !allowedSet.has(s.id));
 const spaces = allSpaces.filter(s => allowedSet.has(s.id));
 const visible = taskVisibility(actor, 't');

 // Rank only bounded recent/active IDs and trim heavy blobs in the list payload;
 // opening a task fetches full result/prompt/usage via GET /api/tasks/:id.
 // Reserve a small indexed slice per visible space before the global cutoff.
 // Reuse the full visibility clause, including author restrictions within a space.
 const recentBySpace = db.prepare(`SELECT t.id FROM tasks t
  WHERE t.space_id=? AND ${visible.sql} AND t.created>strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 days')
  ORDER BY t.created DESC,t.id DESC LIMIT 25`);
 const reserved = allowed.length > 1
  ? allowed.flatMap(id => recentBySpace.all(id,...visible.params).map(row => row.id))
  : [];
 const active = "('queued','scheduled','running','blocked','awaiting_approval','paused')";
 const tasks = db.prepare(`WITH candidate_ids AS MATERIALIZED (
   SELECT id FROM (
    SELECT t.id FROM tasks t
    WHERE ${visible.sql} AND t.created>strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 days')
    ORDER BY t.created DESC, t.id DESC
    LIMIT 2000
   )
   UNION SELECT value FROM json_each(?)
   UNION
   SELECT t.id FROM tasks t
   WHERE ${visible.sql} AND t.status IN ${active}
  ), categories AS MATERIALIZED (
   SELECT t.id, t.space_id, t.created, t.status,
    ${TASK_CATEGORY} category
   FROM candidate_ids c JOIN tasks t ON t.id=c.id
  ), ranked AS (
   SELECT id, category, status,
    row_number() OVER (PARTITION BY category ORDER BY created DESC,id DESC) n,
    row_number() OVER (PARTITION BY category,space_id ORDER BY created DESC,id DESC) ns
   FROM categories
  )
  SELECT ${TASK_FIELDS},r.category
  FROM ranked r JOIN tasks t ON t.id=r.id
  WHERE (r.category IN ('task','notable') AND (r.n<=100 OR r.ns<=25))
   OR (r.category NOT IN ('task','notable') AND (r.n<=50 OR r.ns<=15))
   OR r.status IN ${active}
  ORDER BY t.created DESC,t.id DESC`).all(...visible.params, JSON.stringify(reserved), ...visible.params);
 const questions = !actor.isOwner ? [] : db.prepare(`SELECT q.* FROM questions q JOIN tasks t ON t.id=q.task_id
  WHERE q.answer IS NULL AND ${visible.sql} ORDER BY q.created`).all(...visible.params);
 const events = restricted || !actor.isOwner
  ? db.prepare(`SELECT e.* FROM events e JOIN tasks t ON t.id=e.task_id AND e.space_id=t.space_id
     WHERE ${visible.sql} ORDER BY e.id DESC LIMIT 100`).all(...visible.params)
  : db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 100').all();
 const documents = allowed.length ? db.prepare(`WITH ranked AS (
    SELECT id, row_number() OVER (ORDER BY updated DESC,id DESC) n,
     row_number() OVER (PARTITION BY space_id ORDER BY updated DESC,id DESC) ns
    FROM documents WHERE kind='page' AND space_id IN (${allowed.map(() => '?').join(',')})
   )
   SELECT d.id,d.space_id,d.title,d.source,d.version,d.updated,d.path,d.summary
   FROM ranked r JOIN documents d ON d.id=r.id
   WHERE r.n<=500 OR r.ns<=100 ORDER BY d.updated DESC,d.id DESC`).all(...allowed) : [];
 const admissions = webAdmissions(spaces);
 const languages = workspaceLanguages();
 const common = {
  locale:getLocale(),
  actor: {userId: actor.userId, role: actor.role, adminView: !restricted, writableSpaces: writableSpaces(actor)},
  spaces: spaces.map(({id, name, kind, platform, position, connectors}) =>
   ({id, name, kind, platform, position, connectors: restricted ? [] : connectors, webAdmission: admissions.get(id), locale:languages.get(id) || profile.team?.spaces?.[id]?.locale || null})),
  tasks: tasks.map(row=>row.error ? {...row,error:systemMessage(String(row.error))} : row),
  questions, events:events.map(row=>({...row,message:systemMessage(String(row.message||''))})), documents,
  extensions: extensionState({...actor, spaces: allowed}, restricted),
 };
 if (restricted) return common;
 const summary = claudeTokens();
 const metaKey = JSON.stringify(spaces.map(s => s.id));
 const locale = getLocale();
 let metaCache = metadata.get(locale);
 if (!metaCache || metaCache.key !== metaKey || Date.now() - metaCache.at > META_CACHE_TTL_MS) {
  const {harnesses, provider, fallback} = harnessDashboard();
  metaCache = {
   at: Date.now(),
   key: metaKey,
   value: {
    connections: connectionSummary(spaces),
    harnesses,
    provider,
    fallback,
    chats: (db.prepare("SELECT COUNT(*) n FROM chats WHERE kind!='p2p'").get() as any).n,
    snapshots: readdirSync(join(root, 'snapshots')).filter(f => f.endsWith('.sqlite')).sort().reverse(),
   },
  };
  metadata.set(locale,metaCache);
 }
 const meta = metaCache.value;
 return {
  ...common,
  // Chat platforms a company scene can be built on: every loaded channel that can be a scene's own (scenes.primary).
  platforms: allChannels().filter(c => c.scenes.primary).map(c => ({id: c.id, label: c.appName, description: c.description || ''})),
  connections: meta.connections,
  claudeTokens: summary,
  usageSummary: summary,
  collab: {
   settings: collabSettings(),
   pending: (db.prepare(`SELECT COUNT(*) n FROM (SELECT addressed,task_id,handled FROM chat_messages
     WHERE addressed=1 OR for_owner=1 OR implicit=1 ORDER BY created DESC LIMIT 60) WHERE addressed=1 AND task_id IS NULL AND handled IS NULL`).get() as any).n,
   chats: meta.chats,
  },
  skills: skillCatalog(),
  ...(actor.isOwner ? {mcpCount: enabledMcpCount()} : {}),
  execution: {provider: meta.provider, fallback: meta.fallback},
  harnesses: meta.harnesses,
  supervisor: getSetting('supervisor'),
  preferences: getSetting('preferences'),
  snapshots: meta.snapshots,
  runtime: {node: process.version, timezone: TZ, started: startedAt, workerReady: existsSync(join(root, 'control', 'worker-ready')), larkVersion, facts: runtimeFacts()},
 };
});

}
