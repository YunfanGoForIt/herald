import {t as text} from '../i18n/context.ts';
import {teamContext} from '../team/context.ts';
import {authorizedWork, requestSource, sourceOf, taskOrigin} from './authority.ts';
export {authorizedWork, taskOrigin} from './authority.ts';
// What a task may do: one table of capabilities, each with who may use it and the answer the agent gets when it may
// not. Broker routes, tools and channels ask `can(task, capability, ctx)` instead of deciding for themselves.
// Identity: who.ts. Where data may flow: disclosure.ts. Single operations the owner approves one by one: approvals.ts.
// The CLI friends' fence: guest.ts. Components that bring their own tools keep their argument checks (which flags a
// command may take) next to the tool; the "who may" part is a capability here.
import {AGENT, OWNER} from '../profile.mjs';
import {ownerSpoke, ownerApproved, ownerSeat, memberConfig, taskAudience} from './who.ts';
import {ownerReleased, disclosable} from './disclosure.ts';
import {extensions, friendOpOf, memberValueAllowed, memberValueLabels, ownerActionOf, pluginAuthorize} from '../extensions.ts';
import {getSetting, sessionContainsTest} from '../store.ts';
import {actorForUserId} from '../auth/actor.ts';

type Ctx = Record<string, any>;
/** A capability: who may use it (for people reading the table) and the reason it is refused for a task, or null. */
export type Capability = {who: string, check: (t: any, c: Ctx) => string | null};
const origin = taskOrigin;
/** People the owner treats as himself in chat (setting ownerAliases: [{platform, appId?, senderId}]): their requests
 *  count as his own for personal-data gates. */
export function ownerAlias(o: any): boolean {
 if (!o || o.requestedFromListen || sourceOf(o) === 'overheard') return false;
 const list = getSetting('ownerAliases', []);
 return Array.isArray(list) && list.some((x: any) => x && x.senderId && x.senderId === (o.senderId || o.openId) && (!x.platform || x.platform === o.platform) && (!x.appId || x.appId === o.appId));
}
/** The owner himself asked (his message, his dashboard, or someone he treats as himself). */
export const ownerAsked = (t: any) => { const o = origin(t); return ownerSpoke(t) || (t.mode !== 'distill' && requestSource(t) === 'chat' && ownerAlias(o)); };

/** owner_config parts a main-company member may use: values only (settings, a friend's daily count, and what extensions mark). */
export const valueOnly = (b: any) => (b?.action === 'settings' && !['ownerAliases', 'ownerDirectGithub', 'executor.main', 'executor.order'].includes(String(b?.key || ''))) || memberValueAllowed(b)
 || (b?.action === 'friend' && (String(b.op) === 'daily' || !!friendOpOf(String(b.op))?.memberValue));
/** The same parts as words for prompts and refusals: "action=settings、limits 的数值、friend op=gpus/daily". */
export function memberValueText() {
 const ext = memberValueLabels();
 return ['action=settings', ...ext.actions, `friend op=${[...ext.friendOps, 'daily'].join('/')}`].join(text(', ', '、'));
}
/** owner_config parts a request the owner approved may use: read, check, try and propose an extension. Putting one in
 *  still waits for his yes to the exact files (requireApproval), as for his own tasks. */
export const EXTENSION_PROPOSE = ['list', 'source', 'api', 'check', 'try', 'logs', 'install', 'tool_list'];
export const proposesExtension = (b: any) => b?.action === 'extension' && EXTENSION_PROPOSE.includes(String(b.op || 'list'));
export const SECRET_APPROVED_OPS = ['define', 'list', 'save'];
/** A form change that drops a field also deletes its stored value. */
export function approvedSecretAction(b: any): boolean {
 const op = String(b?.op || 'list');
 return SECRET_APPROVED_OPS.includes(op) && !(op === 'define' && Array.isArray(b.drop) && b.drop.length);
}
export const ownerApprovedConfig = (b: any) => b?.action === 'secret'
 ? approvedSecretAction(b)
 : proposesExtension(b) || !!ownerActionOf(String(b?.action || ''));

/** capability → the reason it is refused for this task (string), or null when allowed. */
export const CAPABILITIES: Record<string, Capability> = {
 // ---- Herald's own settings (owner_config)
 'config.change': {
  get who() { return text('The owner. Members of the primary organization can change values only. Approved requests can propose extensions, manage credentials (define, list, save) and use extension owner actions.', '本人；主公司成员只能改数值；本人批准过的请求能提交扩展/管理凭据(define,list,save)/调扩展本人动作'); },
  check: (t, c) => !authorizedWork(t) ? '只有已授权工作可以修改设置' : ownerSpoke(t) || (ownerApproved(t) && ownerApprovedConfig(c.body)) || (memberConfig(t) && valueOnly(c.body)) ? null
  : memberConfig(t) ? `主公司成员只能改设置数值（${memberValueText()}）；规则、批准、账号、凭据只有${OWNER}本人能改`
  : ownerApproved(t) && c.body?.action === 'extension' ? `${OWNER}批准过的请求只能用 extension 的 ${EXTENSION_PROPOSE.join(' / ')}；其余由他本人发起`
  : ownerApproved(t) && c.body?.action === 'secret' ? `${OWNER}批准过的请求只能用 secret 的 ${SECRET_APPROVED_OPS.join(' / ')}；删除仍由他本人发起`
  : `只有${OWNER}本人发起的任务能修改 ${AGENT} 的设置；别人转述的不算`},
 // ---- messages and wakes
 'message.send': {
  get who() { return text('All tasks except knowledge distillation', '除知识整理轮以外的任务'); },
  check: t => t.mode === 'distill' ? '整理知识轮不发消息' : null},
 'message.otherChat': {
  get who() { return text('Work authorized by the owner', '本人授权的工作'); },
  check: t => ownerReleased(t) ? null : '只有本人授权的工作可以向其他群发消息'},
 'message.disclose': {
  get who() { return text('Recipients with access to everything the task read, or work authorized by the owner', '目标聊天的受众能看到本任务读过的全部资料，或本人授权的工作'); },
  check: (t, c) => ownerSeat(c.target) || ownerReleased(t) || disclosable(t, c.target) ? null
  : '本任务读过该群受众以外的资料（其他公司或私人信息），不能发到这个群；可以发给本人（to=owner）'},
 'wake.schedule': {
  get who() { return text('Work tasks', '工作任务'); },
  check: t => authorizedWork(t) ? null : '只读问答不能安排后续唤醒；请对方提交工作请求'},
 'usage.read': {
  get who() { return text('The owner, global groups, the dashboard and private spaces', '本人、全局群、看板、私人场景'); },
  check: t => { const o = origin(t); return requestSource(t) !== 'overheard' && (ownerSpoke(t) || o.globalGroup || (t.space_id === 'private' && o.platform !== 'web')) ? null : '用量统计只在本人发起或主公司群中提供'; }},
 // ---- knowledge library
 // Q&A too: a correction given in a question round has to reach the library before the session rotates.
 'knowledge.write': {
  get who() { return text('Work, questions and knowledge distillation, excluding listening and tests', '工作、问答和知识整理轮（旁听和测试除外）'); },
  check: t => !['work', 'distill', 'qa'].includes(t.mode) || requestSource(t) === 'overheard' ? '旁听轮不直接改知识库；要点写到 /session/notes.md，会话结束后会自动整理进知识库'
  : origin(t).test || (t.mode === 'distill' && sessionContainsTest(t.session_key)) ? '此会话含功能测试，测试内容不写进知识库' : null},
 'knowledge.delete': {
  get who() { return text('Knowledge distillation or work authorized by the owner', '知识整理轮或本人授权的工作'); },
  check: t => t.mode === 'distill' || ownerReleased(t) ? null : '只有整理知识轮或本人授权的工作可以删除页面'},
 // ---- writes through tools (extension tools, git, GitLab, GitHub, Feishu)
 // Members' work where the owner turned it on (delegated) writes like work he approved: pushes,
 // GitHub/GitLab writes, dev servers. What is risky one by one (merges, default branches, deletions, paid compute,
 // contest submissions) still waits for his yes in approvals.ts or the extension's own check.
 'tool.write': {
  get who() { return text('Authorized work, including routine tasks requested directly by members', '已授权的工作（含成员直接发起的日常工作）'); },
  check: t => authorizedWork(t) ? null : `写操作只在已授权工作中执行；用 request_work 提交给${OWNER}`},
};

/** Adds a channel's or an extension's own capabilities to the table (e.g. channels/feishu/capabilities.ts); a name
 *  already taken is an error, so nobody can loosen an existing rule by redefining it. */
export function defineCapabilities(defs: Record<string, Capability>) {
 const from = definingFor;
 for (const name of Object.keys(defs)) {
  const old: any = CAPABILITIES[name];
  if (old && !(from && old.from === from)) throw new Error('权限名已存在：' + name);
 }
 for (const [name, def] of Object.entries(defs)) CAPABILITIES[name] = Object.assign(def, from ? {from} : {});
}
// Rows an extension defines while it is being loaded are recorded under its name: reloading it (a self-installed
// extension swapped in a running service) may define them again, and unloading it removes them. Nobody else can.
let definingFor = '';
/** Set by the extension loader around an extension's import. */
export function capabilitiesOwner(name: string) { definingFor = name; }
/** Drops the rows an extension defined (when it is unloaded). */
export function dropCapabilitiesOf(owner: string) { for (const [name, c] of Object.entries(CAPABILITIES) as [string, any][]) if (c.from === owner) delete CAPABILITIES[name]; }
/** Why `task` may not use `capability` (the text the agent gets), or null when it may. */
export function can(task: any, capability: string, ctx: Ctx = {}): string | null {
 const c = CAPABILITIES[capability]; if (!c) throw new Error('未知权限：' + capability);
 const denied = c.check(task, ctx);
 if (denied || !extensions.some(e => e.authorize)) return denied;
 const o = taskOrigin(task);
 const role = taskAudience(task);
 const user = o.platform === 'web' ? o.userId : o.teamUserId;
 const actor = user ? actorForUserId(user) : {
  userId: o.userId || o.cliUser || o.senderId || (role === 'owner' ? 'owner' : ''),
  displayName: o.senderName || '', role, isOwner: role === 'owner',
  spaces: task.space_id ? [task.space_id] : [],
 };
 // The request body may contain credentials. Authorizers see only routing metadata.
 const resource = {
  team: teamContext(task), spaceId: task.space_id, taskId: task.id, mode: task.mode, tool: ctx.tool,
  action: ctx.body?.action, operation: ctx.body?.op, targetSpace: ctx.target?.configSpace,
 };
 return !actor || pluginAuthorize(actor, capability, resource) === false ? '扩展授权策略拒绝了此操作' : null;
}
/** Throws a 403 with the reason when the task may not use the capability. */
export function must(task: any, capability: string, ctx: Ctx = {}) {
 const why = can(task, capability, ctx); if (why) throw Object.assign(new Error(why), {statusCode: 403});
}
