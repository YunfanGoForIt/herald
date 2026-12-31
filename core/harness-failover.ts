import {localeForOrigin, localeForTask, translate} from './i18n/server.ts';
import {executionKey} from './execution/profiles.ts';
import {builtinRole} from './tasks/role.ts';
// Model and effort per task role, and what happens after a failed run (handleFailure): a takeover by the next harness
// with a hand-over note, or a later retry. Part of the harness facade (harness.ts).
import {db, credential, getSetting, setSetting, now, event, collabSettings, rotateSession} from './store.ts';
import {TZ_LABEL, localTime, profile} from './profile.mjs';
import {takeoverLines} from './extensions.ts';
import {type Role, harnessLabel, harnessOf, taskRoleMeta} from './harness-registry.ts';
import {executionDown, pickExecution, allowsRole, harnessOrder, limitedUntil, noticeOwner, ready, selectAvailable, setLimited} from './harness-state.ts';
// ---- models and effort per task role
const ROLE_EFFORT_DEFAULTS: Partial<Record<Role, string>> = {listen: 'low', light: 'medium', cli: 'medium', work: 'medium'};
/** Effort per role: work from the collaboration settings, others from roleEfforts (listen falls back to legacy qaEffort). */
export function roleEffort(role: Role): string {
 const st: any = collabSettings();
 if (role === 'work') return st.workEffort;
 const efforts = getSetting('roleEfforts', {}) || {};
 if (role === 'listen') return efforts.listen || st.qaEffort || ROLE_EFFORT_DEFAULTS.listen!;
 return efforts[role] || ROLE_EFFORT_DEFAULTS[role] || taskRoleMeta(role)?.defaultEffort || st.workEffort;
}
export function setRoleEffort(role: Role, effort: string) {
 setSetting('roleEfforts', {...(getSetting('roleEfforts', {}) || {}), [role]: effort});
}
/** The deployment's default model for a harness and role (profile.models.defaults[harness][role], else its work). */
function profileModel(id: string, role: Role): string {
 const d = profile.models?.defaults?.[id] || {};
 return d[role] || d.work || '';
}
/** The model a harness uses for a role: the harness's own choice, then the owner's setting (per-role harnesses) or the
 *  connection's model, then the deployment's default (profile), then the harness's built-in default. */
export function harnessModel(id: string, role: Role, space = 'private', snapshot?: {models: Record<string, string>; connectionModel?: string}): string {
 const h = harnessOf(id);
 if (!h) return '';
 const own = h.model?.(space, role);
 if (own) return own;
 const perRoleModels = snapshot ? snapshot.models : (getSetting('harnessModels', {})?.[id] || {});
 const chosen = h.models?.perRole
  ? (perRoleModels[role] || (role === 'listen' ? (perRoleModels.quiet || perRoleModels.qa) : undefined))
  : (snapshot ? snapshot.connectionModel : h.connection && credential('private', h.connection.kind)?.model);
 return chosen || profileModel(id, role) || h.models?.defaults?.[role] || h.models?.defaults?.work || '';
}
export function setHarnessModel(id: string, role: Role, model: string) {
 const all = getSetting('harnessModels', {}) || {};
 setSetting('harnessModels', {...all, [id]: {...(all[id] || {}), [role]: model}});
}

// ---- failures: usage limit, model-service outage, safeguard refusal, account failure → another harness or a later retry
export const label = (id: string) => harnessLabel(id);
const AUTH_PAUSE_MS = 24 * 60 * 60e3;
/** A relayed harness's rejected / unknown model calls this recent mean its model service is failing. */
const OUTAGE_WINDOW_MS = 60 * 60e3;
const TAKEOVER = '【接手】';
/** HH:MM of an ISO time in the owner's time zone. */
const hhmm = (iso: string) => localTime(iso).slice(11, 16);
/** One tool call of the harness before, on one line: its name and arguments, or the raw row when it isn't one. */
function callLine(x: any, raw: string) {
 const shown = x?.name ? `${x.name} ${typeof x.arguments === 'string' ? x.arguments : JSON.stringify(x.arguments || '')}` : String(raw);
 return shown.replace(/\s+/g, ' ').slice(0, 220);
}
/** The content blocks of an assistant checkpoint (an array, or a message with a content array). */
const contentBlocks = (x: any): any[] => Array.isArray(x) ? x : Array.isArray(x?.content) ? x.content : [];
/** The prompt for the harness taking a task over: what the one before it already did, so it continues instead of
 *  starting over and redoing work it knows nothing of. */
function takeoverPrompt(t: any, from: string): string {
 const goal = String(t.prompt || '').replace(new RegExp(`^${TAKEOVER}[\\s\\S]*?\n【原请求】\n`), '');
 const rows = db.prepare("SELECT kind,text FROM checkpoints WHERE task_id=? AND kind IN ('assistant','tool/call') ORDER BY id DESC LIMIT 60")
  .all(t.id) as any[];
 if (!rows.length) return goal;
 const calls: string[] = [], said: string[] = [];
 for (const r of rows.reverse()) {
  let x: any = null;
  try {
   x = JSON.parse(r.text);
  } catch {}
  if (r.kind === 'tool/call') {
   calls.push(callLine(x, r.text));
   continue;
  }
  for (const c of contentBlocks(x)) {
   if (c?.type === 'text' && c.text?.trim()) said.push(String(c.text).replace(/\s+/g, ' ').slice(0, 600));
  }
 }
 // What it left outside (extensions' takeover lines, e.g. each external action with its error): never submit those again.
 const jobs = takeoverLines(t).map(x => '- ' + x);
 if (localeForTask(t) === 'en') {
  const previous = [...jobs, ...calls.slice(-12).map(c => '- ' + c), ...said.slice(-3).map(c => '> ' + c)];
  return `${TAKEOVER}Continue the task after ${label(from)} stopped. Check the workspace, the actions below and /session/continuity.json first. Preserve existing work and avoid duplicate submissions.\n${previous.join('\n')}\n【原请求】\n${goal}`;
 }
 return `${TAKEOVER}这条请求原由 ${label(from)} 执行，中途它停了（账号、额度或服务问题），现在由你接着做。工作目录里的文件都还在；它已做的事见下，先核对现状再继续，不重做已完成的部分，避免重复提交。完整记录在 /session/continuity.json。
${jobs.length ? `相关外部操作记录：\n${jobs.join('\n')}\n` : ''}它最后的几步操作：
${calls.slice(-12).map(c => '- ' + c).join('\n') || '（无）'}
${said.length ? `它最后说的话：\n${said.slice(-3).map(c => '> ' + c).join('\n')}\n` : ''}【原请求】
${goal}`;
}
/** The harness ready soonest among those (other than `cur`) that are only over their usage limit, if any. */
function firstBack(cur: string, role?: Role) {
 return harnessOrder()
  .filter(id => id !== cur && allowsRole(id, role) && limitedUntil(id) && ready(id))
  .sort((a, b) => Date.parse(limitedUntil(a)!) - Date.parse(limitedUntil(b)!))[0];
}
/** Use the same candidate selection as the initial launch, excluding the failed harness. */
export function selectTakeover(task: any, cur: string, role?: Role): string | null {
 return selectAvailable(task, role, cur);
}
/** Decides what happens to a task whose run failed. Returns a description of what was done, or null (the caller blocks it). */
export function handleFailure(t: any, err: string, lastSaid: string): string | null {
 const cur = t.executor, h = harnessOf(cur);
 let failOrigin: any = {};
 try { failOrigin = JSON.parse(t.origin || '{}'); } catch {}
 if (failOrigin.cli && failOrigin.test && failOrigin.executor && !failOrigin.executorAuto) return null;
 const lastRun = t.session_key && getSetting('sessionRuns', {})?.[t.session_key];
 const failRole: Role = t.execution_role || lastRun?.role || builtinRole(t, failOrigin);
 const requeue = (to: string, error: string, pin = false, profileId?: string, tried?: string[]) => {
  // A failover pin holds for the run it was made for only (executorAuto; the scheduler drops it when it claims the task).
  const sql = `UPDATE tasks SET status='queued',executor=?,execution_tried=?,${pin ? "origin=json_set(origin,'$.executor',?,'$.executorAuto',json('true'),'$.executorProfileAuto',?)," : ''}prompt=?,error=?,next_wake=NULL,updated=? WHERE id=?`;
  db.prepare(sql).run(to, tried ? JSON.stringify(tried) : null, ...(pin ? [to, profileId ?? null] : []), takeoverPrompt(t, cur), error, now(), t.id);
 };
 // Scope failures to this attempt. A previous provider's refusal cannot poison a successful takeover.
 if (t.execution_profile) {
  const key = executionKey(t.execution_profile);
  const call = db.prepare(`SELECT status FROM usage WHERE task_id=? AND provider=? AND created>=?
   ORDER BY created DESC,rowid DESC LIMIT 1`).get(t.id, key, t.run_started || '');
  const auth = h?.authFailed?.(err);
  const reset = h?.limitReset?.(err, lastSaid);
  // The relay marks authentication, rate and service failures explicitly.
  // Other rejected requests (e.g. invalid input) affect only that request.
  const unavailable = limitedUntil(key) || executionDown(t.execution_profile, t.execution_provider);
  if (!unavailable && (call?.status === 'rejected' || (!auth && !reset && call?.status !== 'outcome_unknown'))) return null;
  if (!unavailable) {
   setLimited(key, reset || new Date(Date.now() + (auth ? AUTH_PAUSE_MS : 60_000)).toISOString());
  }
  // One pass through the pool, even when another slow call outlasts an earlier cooldown.
  if (String(t.error).startsWith('【执行档案重试】')) return null;
  const tried: string[] = [...JSON.parse(t.execution_tried || '[]'), t.execution_profile];
  const next = pickExecution(t, failRole, cur, false, tried);
  if (next?.profile) {
   requeue(next.id, '【执行档案接手】上一通道不可用，已切换服务', true, next.profile.id, tried);
   event('progress', translate(localeForTask(t), "Profile {execution_profile} is unavailable. Switching to {second}.", "执行档案 {execution_profile} 不可用，改由 {second} 接手", {execution_profile: t.execution_profile, second: next.profile.id}), t.space_id, t.id);
   return 'takeover';
  }
  // Retry a transient outage once when all matched profiles are cooling down.
  if (next?.retryAt) {
   db.prepare(`UPDATE tasks SET status='scheduled',execution_tried=NULL,origin=json_set(origin,'$.executor',?,'$.executorAuto',json('true')),
    error=?,next_wake=?,updated=? WHERE id=?`).run(cur, '【执行档案重试】等待通道恢复', next.retryAt, now(), t.id);
   return 'retry-after-reset';
  }
  return null;
 }
 // The account can't run at all (expired login, unpaid subscription): out of rotation for a while, the owner told once,
 // the task continues on the next harness right away instead of sitting blocked.
 const auth = h?.authFailed?.(err) || null;
 if (auth) {
  const first = !limitedUntil(cur), until = new Date(Date.now() + AUTH_PAUSE_MS).toISOString();
  setLimited(cur, until);
  const next = selectTakeover(t, cur, failRole);
  if (first) {
   event('error', translate(localeForTask(t), "{first} account unavailable ({auth}). Paused for {third} minutes.", "{first} 账号不可用（{auth}），暂停使用 {third} 分钟", {first: label(cur), auth, third: Math.round(AUTH_PAUSE_MS / 60e3)}), t.space_id, t.id);
   // Only notify the owner when no other harness can take over — silent failover avoids 30-min DM spam.
   if (!next) noticeOwner(t.id, translate(localeForOrigin({ownerDM:true}), "{first} account unavailable ({auth}). No other harness can take over.", "{first} 账号不可用：{auth}，且目前没有其他可用执行器接手。", {first: label(cur), auth}));
  }
  if (next) {
   requeue(next, translate(localeForTask(t), "{first} account unavailable ({auth}). {third} is taking over.", "{first} 账号不可用（{auth}），改由 {third} 接着做", {first: label(cur), auth, third: label(next)}), true);
   event('progress', translate(localeForTask(t), "{first} account unavailable. {second} is taking over.", "{first} 账号不可用，改由 {second} 接着做", {first: label(cur), second: label(next)}), t.space_id, t.id);
   return 'takeover';
  }
  db.prepare("UPDATE tasks SET status='scheduled',error=?,next_wake=?,updated=? WHERE id=?")
   .run(translate(localeForTask(t), "{first} account unavailable ({auth}). No alternative harness is ready. Retrying at {fourth} {TZ_LABEL}.", "{first} 账号不可用（{auth}），也没有其他执行器可接手；{TZ_LABEL} {fourth} 自动重试", {first: label(cur), auth, TZ_LABEL, fourth: hhmm(until)}), until, now(), t.id);
  event('progress', translate(localeForTask(t), "{first} account unavailable. The task will retry at {until}.", "{first} 账号不可用，任务排到 {until} 重试", {first: label(cur), until}), t.space_id, t.id);
  return 'retry-after-reset';
 }
 // Usage limit: the next harness takes this task now (and new ones until the reset); none → retry after the reset.
 const reset = h?.limitReset?.(err, lastSaid) || null;
 if (reset) {
  setLimited(cur, reset);
  const next = selectTakeover(t, cur, failRole);
  if (next) {
   requeue(next, translate(localeForTask(t), "{first} quota exhausted until {third} {TZ_LABEL}. Switching to {fourth}.", "{first} 用量额度已用完（{TZ_LABEL} {third} 重置），改由 {fourth} 执行", {first: label(cur), TZ_LABEL, third: hhmm(reset), fourth: label(next)}), true);
   event('progress', translate(localeForTask(t), "{first} quota exhausted. Switching to {second}.", "{first} 用量额度已用完，改由 {second} 执行", {first: label(cur), second: label(next)}), t.space_id, t.id);
   return 'takeover';
  }
  db.prepare("UPDATE tasks SET status='scheduled',error=?,next_wake=?,updated=? WHERE id=?")
   .run(translate(localeForTask(t), "{first} quota exhausted. Retrying at {third} {TZ_LABEL}.", "{first} 用量额度已用完，{TZ_LABEL} {third} 自动重跑", {first: label(cur), TZ_LABEL, third: hhmm(reset)}), reset, now(), t.id);
  event('progress', translate(localeForTask(t), "{first} quota exhausted. The task will retry at {reset}.", "{first} 用量额度已用完，任务排到 {reset} 重跑", {first: label(cur), reset}), t.space_id, t.id);
  return 'retry-after-reset';
 }
 // The model service behind a relayed harness refused or dropped the calls (outage, no channel, no funds): another
 // harness takes it over once; if every other one is over its limit, the first to come back reruns it after its reset.
 const outage = h?.relayed && db.prepare("SELECT 1 FROM usage WHERE task_id=? AND status IN ('rejected','outcome_unknown') AND created>=?")
  .get(t.id, new Date(Date.now() - OUTAGE_WINDOW_MS).toISOString());
 // Malformed historical context (e.g. missing thinking block or truncated JSON): rotate session and retry once cleanly.
 const brokenCtx = /content\[\]\.thinking|Failed to parse the request body as JSON/i.test(String(err || ''));
 if (brokenCtx && !/^【上下文已重置】/.test(String(t.error || ''))) {
  const base = String(t.session_key || '').split('~')[0].replace(/-r\d+$/, '').replace(/-g\d+$/, '');
  if (base) rotateSession(base);
  requeue(cur, '【上下文已重置】模型返回历史上下文格式错误，已轮换新会话并重试', false);
  event('progress', translate(localeForTask(t), "{first} rejected the conversation history. Retrying with a fresh session.", "{first} 历史上下文格式异常，已轮换会话并重试", {first: label(cur)}), t.space_id, t.id);
  return 'retry-fresh-session';
 }
 if (outage && !/^【执行器故障转/.test(String(t.error || ''))) {
  const next = selectTakeover(t, cur, failRole);
  if (next) {
   requeue(next, `【执行器故障转 ${label(next)}】${label(cur)} 的模型服务出错，改由 ${label(next)} 执行`, true);
   event('progress', translate(localeForTask(t), "{first} model service failed. Switching to {second}.", "{first} 的模型服务出错，改由 {second} 执行", {first: label(cur), second: label(next)}), t.space_id, t.id);
   return 'takeover';
  }
 }
 // The model's own safeguards refused this turn (e.g. a false positive on SSH/rsync work): another harness takes it.
 if (h?.refused?.(err)) {
  const next = selectTakeover(t, cur, failRole);
  if (next) {
   requeue(next, translate(localeForTask(t), "{first} declined this request. Switching to {second}.", "{first} 的安全审查误拦了这条，改由 {second} 执行", {first: label(cur), second: label(next)}), true);
   event('progress', translate(localeForTask(t), "The safety check blocked the request. Switching to {first}.", "安全审查误拦，改由 {first} 执行", {first: label(next)}), t.space_id, t.id);
   return 'takeover';
  }
 }
 if (outage) {
  const back = firstBack(cur, failRole);
  if (back) {
   const at = limitedUntil(back)!;
   db.prepare("UPDATE tasks SET status='scheduled',executor=?,origin=json_set(origin,'$.executor',?,'$.executorAuto',json('true')),error=?,next_wake=?,updated=? WHERE id=?")
    .run(back, back, translate(localeForTask(t), "{first} model service failed. {second} will retry when its quota resets at {fourth} {TZ_LABEL}.", "{first} 的模型服务出错，{second} 额度 {TZ_LABEL} {fourth} 恢复后由它重跑", {first: label(cur), second: label(back), TZ_LABEL, fourth: hhmm(at)}), at, now(), t.id);
   event('progress', translate(localeForTask(t), "{first} model service failed. The task will retry when {second} is available.", "{first} 的模型服务出错，等 {second} 恢复后重跑", {first: label(cur), second: label(back)}), t.space_id, t.id);
   return 'retry-after-reset';
  }
 }
 return null;
}
