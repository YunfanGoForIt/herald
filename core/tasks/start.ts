import {withLocale,t as tr,taskLanguages} from '../i18n/server.ts';
import {teamContext} from '../team/context.ts';
import {requireConnection} from '../access/connections.ts';
import {requireCurrentMembership} from '../team/policy.ts';
import {effectiveTask} from '../access/authority.ts';
// Starting one task: pick the harness, build its container and input, claim the task and launch the executor (on the
// host or detached in its container). Part of the scheduler facade (scheduler.ts).
import {instance} from '../instance.ts';
import {event} from '../store.ts';
import {guideIndex} from '../knowledge/library.ts';
import {buildPrompt, modelChoice, handoff, noteSessionRun, noticeSiblings, taskRole} from '../conversation/conversation.ts';
import {chatContext} from '../conversation/collab.ts';
import {existsSync, readdirSync, rmSync} from 'node:fs';
import {collabSettings, db, getSetting, hash, now, ownerRules, root} from '../store.ts';
import {continuity, saveCheckpoint} from './continuity.ts';
import {executionAttempt} from '../execution/profiles.ts';
import {executionStillAllowed, harnessOf, pickHarness} from '../harness.ts';
import {memoryDirFor, memoryIndex, snapshotMemory} from '../knowledge/memory.ts';
import {turnNote} from '../../prompts/index.mjs';
import {spawn} from 'node:child_process';
import {join, resolve} from 'node:path';
import {kbMounts, kbOverview} from '../knowledge/kb.ts';
import {scopedWorkspace, sessionKeyOf, workspaceOf} from '../container/files.ts';
import {preloadAttachments} from '../conversation/attachments.ts';
import {taskProxy} from '../container/egress.ts';
import {OWN_TOOLS_MOUNT, ownToolsDir} from '../broker/owntools.ts';
import {randomBytes} from 'node:crypto';
import {prepareSkills, releaseSkills} from '../knowledge/skills.ts';
import {mcpServersFor} from '../container/mcp.ts';
import {profileEnv, TZ} from '../profile.mjs';
import {containerExtras, guestBase, persona, promptText, searchProvider} from '../extensions.ts';
import {isDashboardOwner, memberConfig, memberValueText, ownerApproved, ownerSpoke, readSpace, taint, taskAudience} from '../access/index.ts';
import {activeCliTier} from '../access/who.ts';
import {requireWebTaskAccess} from '../auth/web-task.ts';
import {CLI_LIMIT_MS, containerPath, TAIL_CHARS, WORKER_IMAGE, WORKER_TOKEN_TTL_MS, armCliLimit, chatOf, egressArgs, ensureTaskWorkspace, memoryNote, workScratchArgs} from './container-env.ts';
import {cooldown, kick} from './dispatch.ts';
import {brokerURL, exec, running} from './lifecycle.ts';
import {INPUT_FILE, TASK_LABEL, driverExited, watchContainer, writeTaskInput} from './runs.ts';
import {freshenColdSession, prepareSessionHome} from './session-home.ts';
import {depCacheArgs} from './dep-cache.ts';
const START_COOLDOWN_MS=30000;
export type StartStage = 'container' | 'attachments' | 'prompt' | 'prepare';

/** Internal marker for explicit, localized user-facing errors raised by startTask itself (never duck-typed from extensions). */
export class StartUserError extends Error {}

/** Map an internal startTask failure stage to an accurate, safe user-facing message. */
export function startFailureMessage(stage: StartStage, where: 'host' | 'container', label: string, err?: any): string {
 if (err instanceof StartUserError && err.message.trim()) return err.message;
 if (stage === 'attachments') return tr('Could not load task attachments.', '加载任务附件失败');
 if (stage === 'prompt') return tr('Could not prepare the task prompt.', '准备任务上下文失败');
 if (stage === 'prepare' && where === 'host') return tr('Could not prepare the {label} tool container.', '{label} 工具容器准备失败', {label});
 return where === 'host'
  ? tr('Could not start the {label} tool container.', '{label} 工具容器启动失败', {label})
  : tr('The task container failed to start.', '执行容器启动失败');
}

export function deploymentPrompt(task:import('../extension-types.ts').PromptTask,scoped:boolean,guest:boolean) {
 if (scoped) return {extensionTurn:'',persona:'',extensionSystem:'',extensionPrivacy:'',guestBase:''};
 return {
  extensionTurn:promptText('turn',task),persona:persona(),
  extensionSystem:promptText(guest?'guest':'system',task),
  extensionPrivacy:guest?'':promptText('privacy',task),guestBase:guest?guestBase(task):'',
 };
}

export async function startTask(space:string,t:any,leaseValid?:()=>boolean){
 running.set(t.id,{starting:true,taskId:t.id,sessionKey:sessionKeyOf(t),space,background:t.mode==='distill'});
 const started=await startTaskInner(space,t,leaseValid).finally(()=>{if(running.get(t.id)?.starting)running.delete(t.id);});
 // Not started: a slot is free again; if the task is still queued (e.g. the worker image is not ready) it rests 30 s.
 if(!started){
  const status=(db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as any)?.status;
  if(['queued','scheduled'].includes(status))cooldown.set(t.id,Date.now()+START_COOLDOWN_MS);
  kick();
 }
 return started;
}

export async function startTaskInner(space:string,t:any,leaseValid?:()=>boolean){
 const task=effectiveTask(t);
 const {locale,replyLocale}=taskLanguages(task);
 return withLocale(locale,()=>startLocalized(space,task,locale,replyLocale,leaseValid));
}

async function startLocalized(space:string,t:any,locale:import('../i18n/shared.ts').Locale,replyLocale?:import('../i18n/shared.ts').Locale,leaseValid?:()=>boolean){

 const origin=JSON.parse(t.origin);
 const memberRequest=origin.connectionGrantId!==undefined||origin.platform==='web'||origin.teamAdmission||origin.teamUserId||origin.globalGroup;
 function admitted(){
  if(!memberRequest)return true;
  try{
   requireConnection(t,origin);
   requireCurrentMembership(t,origin);
   if(origin.platform==='web')requireWebTaskAccess(t,origin);
   return true;
  }catch(error:any){
   if(error.statusCode!==403)throw error;
   const cancelled=db.prepare("UPDATE tasks SET status='cancelled',next_wake=NULL,pending_schedule=NULL,error=?,updated=? WHERE id=? AND status IN ('queued','scheduled','running')").run(error.message,now(),t.id);
   if(cancelled.changes)event('task',tr('Task cancelled after a membership change.','成员授权已变更，任务已取消'),space,t.id);
   return false;
  }
 }
 if(!admitted())return false;
 if(origin.cliUser&&!activeCliTier(origin.cliUser)){
  db.prepare("UPDATE tasks SET status='cancelled',next_wake=NULL,pending_schedule=NULL,error=?,updated=? WHERE id=? AND status IN ('queued','scheduled')").run('命令行账号已停用',now(),t.id);
  return false;
 }
 // Which harness runs this task (core/harness.ts pickHarness): pinned, the owner's route for it, or the main
 // one; when that one can't run now (over its limit, logged out, key refused), the next available one.
 // The task's kind of work, for the owner's routes by kind (e.g. overheard rounds on a cheaper executor, his own work on Claude).
 const role=origin.executorAuto&&t.execution_role?t.execution_role:taskRole(t,origin,sessionKeyOf(t));
 const pick=pickHarness(t,role),executor=pick.id,h=harnessOf(executor);
 if(pick.retryAt){
  db.prepare("UPDATE tasks SET status='scheduled',next_wake=?,error=?,updated=? WHERE id=? AND status IN ('queued','scheduled')").run(pick.retryAt,pick.problem||'',now(),t.id);
  return false;
 }
 if(!h||pick.problem){
  const error=pick.problem||tr('No harness is available.','没有可用的执行器');
  db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=?").run(error,now(),t.id);
  event('blocked',error,space,t.id);
  return false;
 }
 if(!existsSync(join(root,'control','worker-ready')))return false;
 const attempt=t.attempts+1,token=randomBytes(32).toString('base64url');
 const name=origin.cli?`${instance.prefix}-${t.id}-${attempt}`:`${instance.prefix}-${t.id}`;
 let cliTimer:NodeJS.Timeout|undefined;
 if(!origin.connectionGrantId)freshenColdSession(t);
 const sessionKey=sessionKeyOf(t);
 const sessionScope=pick.binding?'profile-'+pick.binding:undefined;
 const ownerSession=space==='private'&&origin.platform!=='web'&&(origin.isPrivate||isDashboardOwner(origin));
 const privateLibrary=ownerSession||(space==='private'&&origin.platform==='web');
 // The library a task sees: a webhook's task only the shared scope (access/hook.ts).
 const libraryAs=readSpace(t);
 // A start that fails part-way leaves no container, token or 'running' row behind (and never overrides a cancel).
 const discard=async()=>{
  clearTimeout(cliTimer);
  releaseSkills(t.id,attempt);
  await exec('docker',['rm','-f',name]).catch(()=>{});
  db.prepare('DELETE FROM worker_tokens WHERE token=?').run(hash(token));
 };
 const abandon=async(error:string)=>{
  await discard();
  db.prepare("UPDATE tasks SET status='blocked',error=?,updated=? WHERE id=? AND status IN ('queued','scheduled','running')").run(error,now(),t.id);
  event('blocked',error,space,t.id);
  return false;
 };
 let home='',forkFrom:string|null=null,input:any,args:string[]=[],stage:StartStage='container';
 try{
  ({home,forkFrom}=prepareSessionHome(space,sessionKey,h,sessionScope));
  const guest=space==='guest';
  const scoped=scopedWorkspace(t,origin);
  if(scoped)ensureTaskWorkspace(scoped);
  const workspace=scoped||workspaceOf(t);
  const scratch:string[]=t.mode==='work'&&existsSync(workspace)?workScratchArgs(workspace):[];
  args=[
   'run','--rm','--init','--name',name,'--label',`${TASK_LABEL}=${t.id}`,'--network',guest?instance.netGuest:instance.netInternal,'--user','10001:10001','--read-only',
   '--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','256','--memory','4g','--cpus','2','--cpu-shares','256',
   '--oom-score-adj','500','--tmpfs','/tmp:rw,nosuid,size=512m',
   // All web access goes through the read-only egress proxy (allow-listed sites; intranet hosts via the intranet proxy); the broker stays direct.
   // The owner's own authorised work may get the owner-write proxy instead (profile.network.ownerWrite, egress.ts).
   ...egressArgs(guest,await taskProxy(t,name)),
   // The deployment profile (owner, time zone, …) for the rules and tools inside the container.
   '-e',`HERALD_PROFILE=${profileEnv(locale,replyLocale,!!origin.connectionGrantId).HERALD_PROFILE}`,'-e',`TZ=${TZ}`,...scratch,
   // Package caches shared within the space's pool (dep-cache.ts), after the work scratch's cache variables.
   ...(origin.connectionGrantId?[]:depCacheArgs(space)),
   // Repos cloned by the git helper (uid 10003) live in the session; trust them for the agent's own git commands.
   // GIT_CONFIG_PARAMETERS, not GIT_CONFIG_COUNT/KEY_0/VALUE_0: some executors' shells drop env names matching /KEY|TOKEN|…/, which
   // can leave COUNT=1 without KEY_0, and git then fails with "missing config key GIT_CONFIG_KEY_0".
   '-e',`GIT_CONFIG_PARAMETERS='safe.directory'='*'`,
   // Shared command-line tools installed on the host (extensions' CLIs), read-only.
   ...(!origin.connectionGrantId&&existsSync(join(root,'tools'))
    ?['-v',`${join(root,'tools')}:/opt/tools:ro`]
    :[]),
   '-v',`${workspace}:/workspace:${t.mode==='work'?'rw':'ro'}`,
   '-v',`${home}:/session:rw`,
   // Tools Herald wrote for itself in this space (broker/owntools.ts), read-only.
   ...(ownToolsDir(t)?['-v',`${ownToolsDir(t)}:${OWN_TOOLS_MOUNT}:ro`]:[]),
  ];
  const skills=origin.connectionGrantId?{catalog:[],args:[]}:prepareSkills(t,attempt);
  args.push(...skills.args);
  const extra=containerExtras(t,executor);
  for(const [host,target,mode] of extra.mounts)args.push('-v',`${host}:${target}:${mode}`);
  for(const [k,v] of Object.entries(extra.env))if(k!=='PATH')args.push('-e',`${k}=${v}`);
  args.push('-e','PATH='+containerPath(extra));
  // Company folders are mounted only for the owner's own private or dashboard sessions; group sessions read other companies through audited tools.
  // The current rules and harness runners, not the copies baked into the image when it was built.
  // The rules and the profile, current (not the copies baked into the image), at the paths the runners import
  // (/opt/worker/prompts/*.mjs — not the guides, which read_guide serves by audience — and /opt/worker/core/profile.mjs;
  // the image's own helpers still read /opt/worker/profile.mjs).
  for(const f of readdirSync(resolve('prompts')).filter(f=>f.endsWith('.mjs')))args.push('-v',`${resolve('prompts',f)}:/opt/worker/prompts/${f}:ro`);
  args.push(
   '-v',`${resolve('core/profile.mjs')}:/opt/worker/core/profile.mjs:ro`,
   '-v',`${resolve('core/profile.mjs')}:/opt/worker/profile.mjs:ro`,
   '-v',`${resolve('core/protocols')}:/opt/worker/core/protocols:ro`,
   '-v',`${resolve('image/prepare.mjs')}:/opt/worker/prepare.mjs:ro`,
  );
  // The harness folder sits next to the image's node_modules (its runner, notes and plugins import from there).
  args.push('-v',`${h.dir}:/opt/worker/harnesses/${h.id}:ro`);
  // Harnesses running in the container get the same MCP tool server host harnesses use (it only talks to the broker with this task's token).
  if(h.launch.where==='container')args.push(
   '-v',`${resolve('mcp/server.mjs')}:/opt/herald-mcp/mcp/server.mjs:ro`,
   '-v',`${resolve('core/profile.mjs')}:/opt/herald-mcp/core/profile.mjs:ro`,
   '-v',`${resolve('prompts/tools.mjs')}:/opt/herald-mcp/prompts/tools.mjs:ro`,
   '-v',`${resolve('node_modules')}:/opt/herald-mcp/node_modules:ro`,
  );
  args.push(...kbMounts(libraryAs,privateLibrary));
  if(ownerSession){
   for(const s of db.prepare("SELECT id FROM spaces WHERE kind='company'").all() as any[]){
    args.push('-v',`${join(root,'spaces',s.id,'workspace')}:/companies/${s.id}:ro`);
   }
   if(existsSync(join(root,'spaces','guest','workspace')))args.push('-v',`${join(root,'spaces','guest','workspace')}:/companies/guest:ro`);
   taint(t.id,['private']);
  }
  if(ownerSession||ownerSpoke(t)){
   args.push('-v',`${resolve('.')}:/herald/app:ro`);
  }
  db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash(token),t.id,space,Date.now()+WORKER_TOKEN_TTL_MS);
  if(h.launch.where==='host'){
   args.push('-d','--entrypoint','sleep',WORKER_IMAGE,'infinity');
   if(leaseValid && !leaseValid())throw Error('Launch lease expired');
   await exec('docker',args);
  }
  else {
   // Detached, so the run outlives a restart of this service (recoverTasks adopts it); kept after exit (no --rm) until
   // its log tail is read. The task (with its token) is a file only the task user can read, not stdin.
   args.splice(args.indexOf('--rm'),1);
   args.push('-d','-e',`HERALD_INPUT=/session/${INPUT_FILE}`,'--entrypoint','node',WORKER_IMAGE,`/opt/worker/harnesses/${h.id}/${h.launch.runner}`);
  }
  // Claim the task only if it is still queued: a cancel that arrived while the container started wins.
  if((h.launch.where==='host'&&!admitted())||!executionStillAllowed(pick,space,role)){await discard();return false;}
  const deadline=origin.cli?Date.now()+CLI_LIMIT_MS:null;
  // A failover's pin (executorAuto) served this run; later runs pick again (main harness, routes).
  const origin2=origin.executorAuto?"origin=json_remove(origin,'$.executor','$.executorAuto','$.executorProfileAuto'),":'';
  const claimed=db.prepare(`UPDATE tasks SET status='running',${origin2}container=?,executor=?,execution_profile=?,execution_provider=?,execution_role=?,execution_binding=?,execution_tried=?,attempts=?,cli_deadline=?,next_wake=NULL,run_started=?,heartbeat_at=?,updated=? WHERE id=? AND attempts=? AND status IN ('queued','scheduled')`).run(
   name,executor,pick.profile?.id??null,pick.profile?.provider??null,role,pick.binding?executionAttempt(pick.binding,hash(token)):null,
   origin.executorAuto?t.execution_tried??null:null,attempt,deadline,now(),now(),now(),t.id,t.attempts);
  if(!claimed.changes){await discard();return false;}
  if(deadline!==null)cliTimer=armCliLimit(t.id,space,attempt,deadline);
  stage='prompt';
  if(!origin.connectionGrantId&&!t.attempts&&t.mode!=='distill')noticeSiblings(t,origin);
  stage='attachments';
  const images=await preloadAttachments(t,origin,home).catch(error=>{
   if(origin.webImages?.length)throw new StartUserError(tr('Could not load uploaded images. Upload them again.','无法加载本轮上传的图片，请重新上传'),{cause:error});
   return [] as string[];
  });
  stage='prompt';
  const knowledge=kbOverview(libraryAs).filter((d:any)=>d.space_id!=='private'||privateLibrary);
  const ctx=origin.chatId&&!origin.isPrivate?chatContext(origin.appId,origin.chatId,t.created):null;
  const chat=chatOf(t,origin,guest,ctx);
  const st=collabSettings();
  // This message's own notes: who asks and what that allows, and what Herald remembers that bears on it.
  const fresh=!db.prepare("SELECT 1 FROM tasks WHERE session_key=? AND id!=? AND status IN ('complete','scheduled')").get(sessionKey,t.id);
  // What the rules and extension prompt hooks see (worker/policy.mjs builds the system prompt from the same fields).
  const member=memberConfig(t);
  const team=teamContext(t);
  const promptTask={locale,replyLocale,space,mode:t.mode,executor,team,requestSource:team.source,authority:team.authority,audience:taskAudience(t),ownerControl:ownerSpoke(t),ownerApproved:ownerApproved(t),memberConfig:member,memberValues:member?memberValueText():'',chat};
  const memoryDir=memoryDirFor(t);
  try{snapshotMemory(memoryDir,t.id);}catch(e:any){console.error('[memory snapshot]',String(e?.message||e).slice(0,200));}
  // Once per conversation (its first turn): resumed turns already have it, and it is up to 25k characters.
  const kept=!h.nativeMemory&&fresh?memoryIndex(memoryDir):'';
  const keptNote=kept?tr('Long-term memory (MEMORY.md, read only)\n{kept}','【你的长期记忆（MEMORY.md，只读）】\n{kept}',{kept}):'';
  const {extensionTurn,...deployment}=deploymentPrompt(promptTask,!!origin.connectionGrantId,guest);
  const note=[turnNote({...promptTask,extensionTurn}),origin.connectionGrantId?'':memoryNote(t,fresh),keptNote].filter(Boolean).join('\n\n');
  const choice=modelChoice(executor,t,origin,sessionKey,forkFrom,role,pick.profile);
  const runnerOptions=h.input?.(t,space,pick.protocol)||{};
  input={
   locale,replyLocale,
   id:t.id,
   space,
   mode:t.mode,
   executor,
   sessionKey,
   memoryDir,
   home,
   forkFrom,
   container:name,
   skills:skills.catalog,
   guides:origin.connectionGrantId?[]:guideIndex(t),
   continuity:continuity(t,sessionKey),
   audience:ownerSpoke(t)?'owner':'others',
   chat,
   rules:origin.connectionGrantId?[]:ownerRules(origin.configSpace&&space==='private'?origin.configSpace:space,origin.chatId).map((r:any)=>r.text),
   ownerControl:ownerSpoke(t),
   images,
   prompt:(h.handoff!==false&&!h.hasSession(home,sessionKey,sessionScope)?handoff(t,executor):'')
    +buildPrompt(t,note)
    +(images.length?tr('\n\nDownloaded images: {files}. Use view_image to inspect them.','\n\n【消息里的图片】已下载：{files}。用 view_image 查看。',{files:images.join(locale==='en'?', ':'、')}):''),
   ...(pick.profile?{...runnerOptions,...choice,sessionScope}:{...choice,...runnerOptions}),
   maxOutputTokens:st.maxOutputTokens,
   mcpServers:mcpServersFor(t,h.mcpTransports ?? []),
   broker:guest?instance.guestBrokerURL:brokerURL,
   token,
   knowledge,
   idleMinutes:getSetting('preferences').idleCompactMinutes,
   // Deployment and extension text for the rules (policy.mjs runs in the container too, so it gets text, not files).
   ...deployment,
   webSearch:!origin.connectionGrantId&&!!searchProvider(),
  };
  noteSessionRun(sessionKey,{model:input.model,effort:input.effort,role:input.role,harness:executor,profileId:pick.profile?.id??null,providerId:pick.profile?.provider??null});
  // A host harness uses the container only as its shell: prepare /session in it before the driver starts.
  if(h.launch.where==='host'){
   stage='prepare';
   await new Promise<void>((resolve,reject)=>{
    const prep=spawn('docker',['exec','-i',name,'node','/opt/worker/prepare.mjs'],{stdio:['pipe','ignore','pipe']});
    prep.stdin.end(JSON.stringify(input));
    prep.on('error',reject);
    prep.on('close',code=>code===0?resolve():reject(new Error(tr('Could not prepare the {label} workspace.','{label} 工作目录准备失败',{label:h.label}))));
   });
  }
  stage='container';
  // Membership may have changed during attachment loading or container setup.
  if(!admitted()){await discard();return false;}
 }catch(e:any){
  console.error('[startTask]',stage,t.id,String(e?.message||e).slice(0,300));
  return abandon(startFailureMessage(stage,h.launch.where,h.label,e));
 }
 // Cancelled or paused while the container was being prepared.
 if((db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id) as any)?.status!=='running'){await discard();return false;}
 if(h.launch.where!=='host'){
  try{
   writeTaskInput(home,input);
   if(leaseValid && !leaseValid())throw Error('Launch lease expired');
   await exec('docker',args);
  }catch(e:any){
   console.error('[startTask]','container',t.id,String(e?.message||e).slice(0,300));
   rmSync(join(home,INPUT_FILE),{force:true});
   return abandon(startFailureMessage('container','container',h.label,e));
  }
  const w=watchContainer(name,{executor,taskId:t.id,attempt,sessionKey,space,background:t.mode==='distill'});
  w.cliTimer=cliTimer;
  running.set(t.id,w);
  w.on('close',(code:any,tail:string)=>driverExited(t.id,space,w,code,String(tail||'').replaceAll(token,'[redacted]')));
  saveCheckpoint(t.id,executor,'start',input.prompt);
  event('running',tr('Task container started.','已启动隔离执行容器'),space,t.id);
  return true;
 }
 const driverArgs = [h.launch.driver];
 if (h.dir !== resolve('harnesses',h.id)) driverArgs.unshift('--import',new URL('../sdk/register.ts',import.meta.url).href);
 const p:any=spawn('/usr/local/bin/node',driverArgs,{detached:true,env:{...process.env,...profileEnv(locale,replyLocale,!!origin.connectionGrantId)},stdio:['pipe','pipe','pipe']});
 p.executor=executor;
 p.taskId=t.id;
 p.attempt=attempt;
 p.sessionKey=sessionKey;
 p.space=space;
 p.background=t.mode==='distill';
 running.set(t.id,p);
 if(h.launch.where==='host'&&p.pid)db.prepare('UPDATE tasks SET driver_pid=? WHERE id=?').run(p.pid,t.id);
 saveCheckpoint(t.id,executor,'start',input.prompt);
 let tail='';
 const keepTail=(b:any)=>{tail=(tail+b.toString()).slice(-TAIL_CHARS);};
 p.stdout.on('data',keepTail);
 p.stderr.on('data',keepTail);
 p.on('error',()=>event('error',tr('The task container failed to start.','执行容器启动失败'),space,t.id));
 p.cliTimer=cliTimer;
 p.on('close',(code:any)=>driverExited(t.id,space,p,code,tail.replaceAll(token,'[redacted]')));
 p.stdin.end(JSON.stringify(input));
 event('running',tr('Task container started.','已启动隔离执行容器'),space,t.id);
 return true;
}
