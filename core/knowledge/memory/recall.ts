import {t as tr} from '../../i18n/context.ts';
// Keyword extraction, relevance scoring, automatic memory attachment (memoryFor), and the recall tool.
import {db} from '../../store.ts';
import {readSpace} from '../../access/disclosure.ts';
import {webHistoryFilter, webTaskVisible} from '../../auth/web-task.ts';
import {kbSearch} from '../kb.ts';
import {AGENT, OWNER, TZ_LABEL, profile, tzOffset} from '../../profile.mjs';
import {attachScopes, clip, episodeScope, origin, recallScopes, requestText, sg, traces} from './episodes.ts';

const STOP_WORDS = '说的 似乎 无法 完了 上次 一下 一个 这个 那个 什么 怎么 怎样 为什么 为啥 现在 还是 可以 是否 我们 你们 他们 自己 没有 不是 就是 然后 但是 因为 所以 如果 已经 知道 看看 帮我 一起 这些 那些 之前 刚才 还有 时候 东西 问题 情况 这样 那样 需要 应该 能不能 有没有 好的 谢谢 收到 同学 后来 怎么样 能用 解决 处理 结果 进展 大家 老师 请问 麻烦';
const STOP = new Set([
 ...STOP_WORDS.split(' '),
 ...'about also and are can could did does for from have how into please tell that the their there these this those what when where which who will with would you your'.split(' '),
 ...[AGENT, AGENT.toLowerCase(), OWNER, profile.owner.nickname].filter(Boolean),
]);
const seg = new Intl.Segmenter('zh', {granularity: 'word'});
const PARTICLES = '的了是在和与及说问也都就又要把被让给对向从到我你他她它这那吗呢吧啊么个呀哦嗯';

/** Distinct keywords of a message: Chinese words of 2+ characters, and ids/names of 3+ letters or digits. */
export function keywords(text: string, max = 14) {
 const s = String(text || '').replace(/<at[^>]*>[^<]*<\/at>/g, ' ').replace(/https?:\/\/\S+/g, ' ').slice(0, 4000);
 const words = new Set<string>();
 for (const m of s.match(/[A-Za-z0-9][\w.-]{2,}/g) || []) {
  const token=m.toLowerCase().replace(/[.-]+$/,'');
  if (token.length>=3 && !STOP.has(token)) words.add(token);
 }
 if (!/\p{Script=Han}/u.test(s)) return [...words].slice(0,max);
 let run = '';
 const flush = () => { if (run.length >= 2 && run.length <= 6 && !STOP.has(run)) words.add(run); run = ''; };
 for (const w of seg.segment(s)) {
  const x = w.segment.trim();
  if (w.isWordLike && /^[一-鿿]$/.test(x) && !PARTICLES.includes(x)) { run += x; continue; }
  flush();
  if (w.isWordLike && /[一-鿿]/.test(x) && x.length >= 2 && !STOP.has(x)) words.add(x);
 }
 flush();
 return [...words].sort((a, b) => b.length - a.length).slice(0, max);
}

const SAME_CHAT_BOOST = 1.5;
const RECENCY_DAYS = 21;

function score(e: any, kws: string[], chatId: string | null) {
 let s = 0;
 const lc = (x: any) => String(x || '').toLowerCase();
 const fields: [string, number][] = [
  [lc(e.title), 3], [lc(e.request), 2], [lc(e.outcome), 1], [lc(e.traces), 2], [lc(e.asker) + ' ' + lc(e.place), 1.5],
 ];
 for (const k of kws) {
  let hit = 0;
  for (const [f, w] of fields) {
   if (f.includes(k)) hit += w;
  }
  s += hit * Math.min(4, k.length) / 2;
 }
 if (!s) return 0;
 if (chatId && e.chat_id === chatId) s *= SAME_CHAT_BOOST;
 const days = (Date.now() - Date.parse(e.created)) / 86400e3;
 return s / (1 + days / RECENCY_DAYS);
}

function candidates(scopes: string[], t: any, limit = 3000) {
 if (!scopes.length) return [];
 const user = t.space_id === 'guest' ? origin(t).cliUser : null;
 const filter = webHistoryFilter(t, 'task_id');
 const sql = `SELECT * FROM episodes WHERE scope IN (${scopes.map(() => '?').join(',')}) AND task_id!=?
  AND ${filter.sql} ${user ? 'AND cli_user=?' : ''} ORDER BY created DESC LIMIT ?`;
 return db.prepare(sql).all(...scopes, t.id, ...filter.params, ...(user ? [user] : []), limit) as any[];
}

const line = (e: any) => {
 const who = e.asker ? ' · ' + e.asker : '';
 const trace = String(e.traces || '').split('；', 1)[0];
 const detail = trace && !/^(?:用到|链接)：/.test(trace) ? `（${clip(trace, 60)}）` : '';
 return `- [${sg(e.created)} · ${e.place}${who}] ${clip(e.title, 50)} → ${clip(e.outcome, 110)}${detail}（#${e.task_id.slice(0, 8)}）`;
};

const RELEVANT_MIN_SCORE = 1.5;
const MAX_RELEVANT = 5;
const MAX_RECENT = 4;
const WIDER_MIN_SCORE = 3;

/** Tag that marks a chat's profile page in the knowledge library. */
export const chatTag = (chatId: string) => 'chat:' + chatId;
const PROFILE_CHARS = 700;

function chatProfile(chatId: string | null | undefined, scopes: string[]) {
 if (!chatId || !scopes.length) return '';
 const page: any = db.prepare(`SELECT path,title,summary,body FROM documents WHERE path IS NOT NULL AND tags LIKE ? AND space_id IN (${scopes.map(() => '?').join(',')}) ORDER BY updated DESC LIMIT 1`)
  .get('%' + chatTag(chatId) + '%', ...scopes);
 if (!page) return '';
 return `${tr('[Group profile] ','【本群档案】')}/library/${page.path}（${clip(page.title, 40)}）：\n${clip(String(page.body || page.summary).trim(), PROFILE_CHARS)}`;
}

/** Memory block attached to a message plus matching knowledge pages. */
export function memoryFor(t: any, freshSession: boolean) {
 if (t.mode === 'distill' || origin(t).test) return '';
 const o = origin(t), scopes = attachScopes(t), kws = keywords(`${t.title || ''}\n${t.prompt || ''}`);
 const pool = candidates(scopes, t);
 const relevant = kws.length
  ? pool.map(e => ({e, s: score(e, kws, o.chatId || null)}))
   .filter(x => x.s >= RELEVANT_MIN_SCORE)
   .sort((a, b) => b.s - a.s)
   .slice(0, MAX_RELEVANT)
   .map(x => x.e)
  : [];
 const recent = freshSession && o.chatId
  ? pool.filter(e => e.chat_id === o.chatId && !relevant.includes(e)).slice(0, MAX_RECENT)
  : [];
 const parts: string[] = [];
 const profile = freshSession ? chatProfile(o.chatId, scopes) : '';
 if (profile) parts.push(profile);
 if (relevant.length) parts.push(`${tr('[Related memories] Prior answers may be outdated. Use recall id=<id> to read details.','【相关记忆】你以前做过的、和这条有关的事（是你当时的答复，可能已被纠正；细节用 recall id=<#编号> 读全文）：')}\n${relevant.map(line).join('\n')}`);
 if (recent.length) parts.push(`${tr('[Recent work in this chat]','【本聊天最近做过的事】')}\n${recent.map(line).join('\n')}`);
 const wider = recallScopes(t).filter(s => !scopes.includes(s));
 if (kws.length && wider.length) {
  const n = candidates(wider, t, 2000).filter(e => score(e, kws, null) >= WIDER_MIN_SCORE).length;
  if (n) parts.push(tr('There are {n} other potentially relevant memories. Use recall if needed. Do not disclose them in this chat.', '（其他范围还有 {n} 条可能相关的记忆，需要时用 recall 查；那些内容不能直接发到本聊天。）',{n}));
 }
 if (kws.length) {
  try {
   const pages = (kbSearch(readSpace(t), kws.slice(0, 6).join(' '), 6) as any[])
    .filter((p: any) => scopes.includes(p.scope) || p.scope === 'shared')
    .slice(0, 3);
   if (pages.length) parts.push(`${tr('[Related pages] Read these before answering.','【相关知识页】先读再答，别凭印象说不知道：')}\n${pages.map(p => `- ${p.path || p.id}：${clip(p.title, 60)}${p.summary ? `——${clip(p.summary, 120)}` : ''}`).join('\n')}`);
  } catch {}
 }
 return parts.join('\n');
}

const MIN_ID_CHARS = 4;

function openTask(task: any, prefix: string, scopes: string[], user: any) {
 const t: any = db.prepare('SELECT * FROM tasks WHERE id LIKE ?').get(prefix + '%');
 if (!t || t.mode === 'distill' || ['complete', 'cancelled'].includes(t.status)) return null;
 if (!scopes.includes(episodeScope(t)) || !webTaskVisible(task, t.id)) return null;
 if (user && origin(t).cliUser !== user) return null;
 const callRows = db.prepare("SELECT text FROM checkpoints WHERE task_id=? AND kind='tool/call' ORDER BY id DESC LIMIT 5").all(t.id) as any[];
 const latestCalls = callRows.reverse().map(c => clip(c.text, 240));
 return {
  space_id: episodeScope(t), id: t.id.slice(0, 8), when: `${sg(t.created)} ${TZ_LABEL}`, status: t.status, executor: t.executor,
  title: clip(t.title, 120), request: requestText(t), traces: traces(t), latestCalls,
  note: tr('The task is still active. Its current state, request and recent calls are shown. Use schedule_wake to check again later.','这项还没结束，所以还没有记忆：上面是它现在的状态、请求和最近的工具调用；要等它的结果，用 schedule_wake 过一会儿再查'),
 };
}

function recallOne(task: any, b: any, scopes: string[], user: any) {
 const prefix = String(b.id).trim().replace(/^#/, '').slice(0, 36);
 const notFound = () => Object.assign(new Error(tr('Memory not found or unavailable in this workspace.','没有这条记忆，或当前场景不能读')), {statusCode: 404});
 if (prefix.length < MIN_ID_CHARS) throw notFound();
 const e: any = db.prepare('SELECT * FROM episodes WHERE task_id LIKE ?').get(prefix + '%');
 if (!e) {
  const open = openTask(task, prefix, scopes, user);
  if (open) return open;
 }
 if (!e || !scopes.includes(e.scope) || (user && e.cli_user !== user) || !webTaskVisible(task, e.task_id)) throw notFound();
 const full: any = db.prepare('SELECT prompt,result,error FROM tasks WHERE id=?').get(e.task_id) || {};
 const callRows = db.prepare("SELECT text FROM checkpoints WHERE task_id=? AND kind='tool/call' ORDER BY id LIMIT 40").all(e.task_id) as any[];
 const calls = callRows.map(c => clip(c.text, 240));
 return {
  space_id: e.scope, id: e.task_id.slice(0, 8), when: `${sg(e.created)} ${TZ_LABEL}`, place: e.place, asker: e.asker, status: e.status,
  request: clip(full.prompt, 4000), answer: clip(full.result, 6000), error: full.error ? clip(full.error, 1000) : undefined,
  traces: e.traces, toolCalls: calls,
 };
}

function localMidnight(day: any) {
 const utc = Date.parse(String(day) + 'T00:00:00Z');
 return new Date(utc - tzOffset(new Date(utc)) * 60e3);
}

export function recall(w: any, b: any) {
 const t = w.task, scopes = recallScopes(t), user = t.space_id === 'guest' ? origin(t).cliUser : null;
 if (b?.id) return recallOne(t, b, scopes, user);
 const limit = Math.min(30, Math.max(1, Number(b?.limit) || 10));
 const only = b?.scope ? [String(b.scope)].filter(s => scopes.includes(s)) : scopes;
 if (b?.scope && !only.length) throw Object.assign(new Error(tr('This workspace cannot recall events in {scope}.','当前场景不能回忆 {scope} 的事',{scope:b.scope})), {statusCode: 403});
 let pool = candidates(only, t, 5000);
 const chatId=origin(t).chatId;
 if (b?.chat && chatId) pool = pool.filter(e => e.chat_id === chatId);
 const dayStart = (d: any) => localMidnight(d).toISOString();
 const dayEnd = (d: any) => new Date(localMidnight(d).getTime() + 86400e3).toISOString();
 if (b?.since) pool = pool.filter(e => e.created >= dayStart(b.since));
 if (b?.until) pool = pool.filter(e => e.created < dayEnd(b.until));
 if (b?.who) pool = pool.filter(e => String(e.asker || '').includes(String(b.who)));
 const kws = keywords(String(b?.query || ''));
 const ranked = kws.length
  ? pool.map(e => ({e, s: score(e, kws, chatId || null)})).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.e)
  : pool;
 const items = ranked.slice(0, limit).map(e => ({
  space_id: e.scope, id: e.task_id.slice(0, 8), when: sg(e.created), place: e.place, asker: e.asker, status: e.status,
  title: e.title, outcome: clip(e.outcome, 300), traces: clip(e.traces, 200),
 }));
 return {
  count: ranked.length, items,
  hint: ranked.length ? tr('Use an ID to read the original request, complete answer and tool calls.','用 id 读一条的全文（原始请求、完整答复、工具调用）') : tr('No matches. Try a name, project or reference ID, or remove the date and scope filters.','没找到：换个关键词（人名、项目名、记录编号），或去掉日期/范围条件'),
 };
}
