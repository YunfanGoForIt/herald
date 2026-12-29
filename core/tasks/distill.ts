import {requestSource} from '../access/authority.ts';
// Knowledge distillation, daily library upkeep (librarian) and one-time backlog backfill.
import {readFileIn} from '../container/files.ts';
import {join} from 'node:path';
import {taskCreate} from './scheduler.ts';
import {collabSettings, db, getSetting, hash, now, root, sessionContainsTest, setSetting, event} from '../store.ts';
import {available, canRunTasks, harnessOf, mainHarness} from '../harness.ts';
import {localTime} from '../profile.mjs';
import {distillPrompt, librarianPrompt} from '../../prompts/tasks.mjs';
import {chatTag, spokenResult} from '../knowledge/memory.ts';

// Past this age the conversation's 1-hour prompt cache is gone (see distill()).
const DISTILL_CACHE_MS = 55 * 60e3;
// Past this context size, distill from a compact digest in a fresh light session instead of resuming 100k–500k context.
const DISTILL_RESUME_MAX_TOKENS = 100000;
const DISTILL_DIGEST_MAX_CHARS = 14000;
const DISTILL_NOTES_MAX_CHARS = 4000;
// At most this many idle sessions are queued by the one-time distillation backlog.
const BACKLOG_MAX = 12;

const SQL_DISTILL_ACTIVE = "SELECT id FROM tasks WHERE mode='distill' AND status IN ('queued','running')";
const SQL_DISTILL_TASKS = "SELECT id,mode,title,prompt,origin,taint,usage,result,executor,updated FROM tasks WHERE session_key=? AND mode!='distill' AND updated>? ORDER BY updated";
const SQL_LAST_EXECUTOR = "SELECT executor FROM tasks WHERE session_key=? AND mode!='distill' ORDER BY updated DESC LIMIT 1";
const SQL_DISTILL_PENDING = "SELECT id FROM tasks WHERE mode='distill' AND status IN ('queued','running','awaiting_approval')";
const SQL_LIBRARY_SCOPES = "SELECT space_id scope,MAX(updated) changed,COUNT(*) n FROM documents WHERE kind='page' AND path IS NOT NULL GROUP BY space_id";
const SQL_BACKLOG_SESSIONS = "SELECT session_key key,space_id space,MAX(updated) last FROM tasks WHERE session_key IS NOT NULL AND executor!='' AND mode!='distill' GROUP BY session_key HAVING last BETWEEN ? AND ? ORDER BY last DESC";

// Output/context tokens recorded in a task's usage; 0 when missing or unreadable.
const outputTokens = (t: any) => { try { return JSON.parse(t.usage).total?.output_tokens || 0; } catch { return 0; } };
const contextTokens = (t: any) => { try { return Number(JSON.parse(t.usage || '{}').contextTokens) || 0; } catch { return 0; } };
const taintLabels = (t: any) => { try { return JSON.parse(t.taint || '[]'); } catch { return []; } };
const originOf = (t: any) => { try { return JSON.parse(t.origin || '{}'); } catch { return {}; } };

function buildDistillDigest(tasks: any[], space: string, sessionKey: string) {
 const items = tasks.map(t => {
  const when = localTime(t.updated).slice(5);
  const title = String(t.title || '').replace(/^旁听：/, '').slice(0, 80);
  const asked = String(t.prompt || '').slice(-500).replace(/\s+/g, ' ');
  const answer = spokenResult(t).replace(/\s+/g, ' ').slice(0, 1800);
  return `- [${when}] ${title}\n  请求：${asked}\n  回复：${answer}`;
 });
 let digest = items.join('\n');
 if (digest.length > DISTILL_DIGEST_MAX_CHARS) digest = '…\n' + digest.slice(-DISTILL_DIGEST_MAX_CHARS);
 const home = join(root, 'spaces', space, 'sessions', sessionKey);
 try {
  const notes = readFileIn([home], join(home, 'notes.md'), 2 * 1024 * 1024).toString('utf8').trim().slice(0, DISTILL_NOTES_MAX_CHARS);
  if (notes) digest += `\n\n【会话交接笔记】\n${notes}`;
 } catch { /* No readable notes for this session. */ }
 return digest;
}

// The chat's profile page (memory.ts chatProfile): the pass keeps it current.
function profileHint(o: any) {
 if (!o.chatId || o.isPrivate) return '';
 const chat: any = db.prepare('SELECT name FROM chats WHERE app_id=? AND chat_id=?').get(o.appId, o.chatId);
 const name = String(chat?.name || '').replace(/[\/\\]/g, ' ').trim() || o.chatId;
 return `\n\n本群档案：path chats/${name}.md，tags 里必须有 ${chatTag(o.chatId)}（系统靠它把档案附在本群每条消息前）。没有就新建，有就更新：这个群对应的项目和产品、代码仓库和线上源码、部署位置、各人负责什么、定下来的规矩和被纠正过的事实（写明日期）。只写长期有效的，控制在 40 行内；被推翻的旧说法直接改掉。`;
}

export async function distill(sessionKey: string, space: string, last: string) {
 if (space === 'guest') return false; // friends' one-off requests: nothing to file, and their sessions stay private
 // The pass resumes the conversation to read it from the prompt cache (1-hour TTL). Past ~55 minutes the cache is gone and
 // the pass would re-write the whole context at full price: skip it.
 if (Date.now() - Date.parse(last) > DISTILL_CACHE_MS) return false;

 const ranOn = (db.prepare(SQL_LAST_EXECUTOR).get(sessionKey) as any)?.executor;
 if (harnessOf(ranOn)?.nativeMemory && !collabSettings().distillNative) return false;
 const state = getSetting('distilled', {});
 if (state[sessionKey] === last) return false;
 if (db.prepare(SQL_DISTILL_ACTIVE).get()) return true;
 state[sessionKey] = last;
 setSetting('distilled', state);
 // The distiller resumes the entire native session, including earlier turns outside this query's time range.
 if (sessionContainsTest(sessionKey)) return false;
 // Web side conversations are private to their authors. Keep explicit knowledge writes,
 // but never distil a private transcript into a library shared by the space.
 const privateWeb = db.prepare(`SELECT 1 FROM tasks WHERE session_key=? AND
  (json_extract(origin,'$.ownerAnswerId') IS NOT NULL OR
   (json_extract(origin,'$.answeredByOwner') AND prompt LIKE '本人回复了你此前提出的问题。%') OR
   json_extract(origin,'$.platform')='web' OR
   (space_id!='private' AND json_extract(origin,'$.webThread') IS NOT NULL)) LIMIT 1`).get(sessionKey);
 if (privateWeb) return false;
 const tasks = db.prepare(SQL_DISTILL_TASKS).all(sessionKey, state['@' + sessionKey] || '') as any[];
 state['@' + sessionKey] = last;
 setSetting('distilled', state);
 // Never distil overheard-only sessions: low signal and frequent container churn.
 const realTasks = tasks.filter(t => requestSource(t) !== 'overheard');
 if (!realTasks.length) return false;
 // Skip if the session already wrote directly to KB without substantial new work afterwards.
 const ids = realTasks.map(t => t.id);
 const placeholders = ids.map(() => '?').join(',');
 const sources = ids.map(id => `任务 ${id}`);
 const kbEv: any = db.prepare(`SELECT MAX(created) last FROM events WHERE kind='knowledge' AND task_id IN (${placeholders})`).get(...ids);
 const kbDoc: any = db.prepare(`SELECT MAX(created) last FROM document_versions WHERE source IN (${placeholders})`).get(...sources);
 const lastKb = [kbEv?.last, kbDoc?.last].filter(Boolean).sort().pop() || '';
 if (lastKb) {
  const afterKb = realTasks.filter(t => t.updated > lastKb);
  const afterOut = afterKb.reduce((n, t) => n + outputTokens(t), 0);
  if (afterKb.length < 2 && afterOut < 4000) return false;
 }
 const output = realTasks.reduce((n, t) => n + outputTokens(t), 0);
 // Worth a distillation pass only when the conversation produced real content.
 // Answers sent with send_message before a "[静默]" result count too (spokenResult).
 const said = realTasks.filter(t => spokenResult(t).length >= 80 && !/^\s*\[静默\]\s*$/.test(spokenResult(t)));
 const substantive = output >= 5000
  || (said.length >= 2 && output >= 2500)
  || realTasks.some(t => said.includes(t) && outputTokens(t) >= 2500);
 if (!substantive) return false;
 const lastTask = realTasks[realTasks.length - 1];
 const lastOrigin = originOf(lastTask);
 const maxContext = Math.max(0, ...tasks.map(contextTokens));
 // Native sessions and inherited notes can include earlier or overheard turns outside
 // the summary window. Retain all read scopes even when excluding a turn from the digest.
 const labels = new Set<string>();
 for (const row of db.prepare("SELECT taint FROM tasks WHERE session_key=? AND space_id=? AND taint!='[]'").iterate(sessionKey, space)) {
  for (const label of taintLabels(row)) labels.add(label);
 }
 const title = '整理知识：' + String(lastTask.title).replace(/^旁听：/, '').slice(0, 40);
 const executor = harnessOf(lastTask.executor) ? lastTask.executor : undefined;
 const lite = maxContext > DISTILL_RESUME_MAX_TOKENS;
 const prompt = lite
  ? `${distillPrompt}${profileHint(lastOrigin)}\n\n【本会话摘要（原会话上下文 ${Math.round(maxContext / 1000)}k 过大，已改用摘要整理）】\n${buildDistillDigest(realTasks, space, sessionKey)}`
  : distillPrompt + profileHint(lastOrigin);
 // The suffix distinguishes chat rotations and forks. A second pass on the
 // same day must also start clean, even when it is for the same generation.
 const distillSession = lite
  ? `distill-lite-${hash(JSON.stringify([space, sessionKey, last])).slice(0, 32)}`
  : sessionKey;
 // Small warm sessions resume to hit prompt cache; huge sessions run a fresh light digest pass.
 const id = await taskCreate(
  space,
  title,
  prompt,
  'distill',
  {...lastOrigin, executor, ...(lite ? {distillLite: true} : {})},
  true,
  distillSession,
 );
 db.prepare('UPDATE tasks SET taint=? WHERE id=?').run(JSON.stringify([...labels]), id);
 return true;
}

// Daily (and once at start): one scope at a time, only scopes that changed since their last pass.
export async function librarian() {
 if (!canRunTasks()) return;
 if (db.prepare(SQL_DISTILL_PENDING).get()) return;
 const st = getSetting('librarian', {});
 const day = localTime(new Date(), 10);
 const hour = Number(localTime(new Date(), 13).slice(11));
 if (st.day === day && st.started) return;
 if (st.day && st.day !== day && hour < 4) return;
 if (st.day !== day) { st.day = day; st.done = []; st.started = false; }
 for (const row of db.prepare(SQL_LIBRARY_SCOPES).all() as any[]) {
  if (st.done.includes(row.scope) || row.n < 2 || (st.seen?.[row.scope] && st.seen[row.scope] >= row.changed)) continue;
  st.done.push(row.scope);
  st.seen = {...(st.seen || {}), [row.scope]: now()};
  setSetting('librarian', st);
  if (row.scope === 'shared') continue;
  const space = row.scope;
  const origin = space === 'private' ? {platform: 'dashboard'} : {platform: 'system', configSpace: space};
  const id = await taskCreate(space, '整理知识库：' + row.scope, librarianPrompt(row.scope), 'distill', origin, true, `kb-${row.scope}-${day}`);
  db.prepare('UPDATE tasks SET taint=? WHERE id=?').run(JSON.stringify([space === 'private' ? 'private' : space]), id);
  return;
 }
 st.started = true;
 setSetting('librarian', st);
}

// One-time: sessions that went idle before knowledge distillation existed are distilled once, newest first.
export async function distillBacklog() {
 if (getSetting('distillBackfill', null) || !available(mainHarness())) return;
 setSetting('distillBackfill', now());
 const from = new Date(Date.now() - 86400e3).toISOString();
 const to = new Date(Date.now() - 60 * 60e3).toISOString();
 const rows = db.prepare(SQL_BACKLOG_SESSIONS).all(from, to) as any[];
 let n = 0;
 for (const r of rows) {
  if (n >= BACKLOG_MAX) break;
  if (await distill(r.key, r.space, r.last).catch(() => false)) n++;
 }
 if (n) event('progress', `知识库补整理：${n} 个会话已排队`, null);
}
