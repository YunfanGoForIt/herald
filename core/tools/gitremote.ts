import {localeForUser, translate} from '../i18n/server.ts';
import {requireWebTaskAccess} from '../auth/web-task.ts';
import {requireConnection} from '../access/connections.ts';
import {requireCurrentMembership} from '../team/policy.ts';
import {authorizedWork,effectiveTask,ownerReleased,taskOrigin} from '../access/authority.ts';
// Git over SSH to the configured GitLab (profile.gitlab.host) and to GitHub, with explicit opt-in
// streaming repo-scoped HTTPS fallback for GitHub when SSH keys are absent (writes separately opt-in).
// Task containers have no route out, so forwarders on Herald's internal gateway mediate all git traffic.
// Each call runs in a throwaway helper container (herald-git: git + ssh, same uid as the agent so files stay
// its own) that mounts only this task's session and workspace; credentials enter that container alone,
// through stdin, into tmpfs — the agent never shares a container with it, and real GitHub tokens stay on the host.
// Repository config cannot run code or redirect the remote outside the authorized repository.
import {instance} from '../instance.ts';
import net from 'node:net';
import {execFile} from 'node:child_process';
import {readFileSync,existsSync,lstatSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {db,root,event,getSetting} from '../store.ts';
import {sessionHome,workspaceOf} from '../container/files.ts';
import {profile,OWNER,AGENT} from '../profile.mjs';
import {ownerApproved,ownerSpoke} from '../access/index.ts';
import {enqueue} from '../conversation/collab.ts';
import {ownerInbox} from '../broker/desk.ts';
import {resolveGithubToken,canReadPrivateGithubRepo} from './github.ts';
import {
 isGitHttpsEnabled,isGitHttpsPushEnabled,gitHttpsPort,startGitHttpsProxy,buildHttpsGitConfig,sanitizeHttpsGitOutput,
 type GitHttpsProxyHandle,type HttpsWriteConstraint,
} from './gitremote-https.ts';

const GATEWAY=instance.gateway,PORT=2222,GITLAB=String(profile.gitlab.host||'').replace(/^https?:\/\//,'').replace(/[:/].*$/,''),TARGET=GITLAB+':22';
const inIntranet=(host:string)=>(profile.network.intranetHosts||[]).some((h:string)=>host===h||host.endsWith('.'+h));
const PROXY=(()=>{const p=String(profile.network.intranetProxy||'');if(!p||!inIntranet(GITLAB))return null;const u=new URL(/^\w+:\/\//.test(p)?p:'http://'+p);return {host:u.hostname,port:Number(u.port)||8080};})();
// GitHub is public: a second forwarder on the gateway connects straight to github.com:22.
const GITHUB_PORT=2223;
const HOSTS:Record<string,{keys:string,port:number,alias:string,label:string}>={
 gitlab:{keys:join(root,'secrets','gitlab-ssh'),port:PORT,alias:GITLAB,label:`git@${GITLAB}:`},
 github:{keys:join(root,'secrets','github-ssh'),port:GITHUB_PORT,alias:'github.com',label:'git@github.com:'},
};
// One git operation at a time per local repository (a second sync waits instead of writing alongside).
const locks=new Map<string,Promise<unknown>>();
// The same checkout may serve several remotes. Separate member mounts may use identical container paths.
export function checkoutLockKey(task:any,dir:string) {
 const [mount,...parts]=dir.slice(1).split('/');
 return join(mount==='workspace'?workspaceOf(task):sessionHome(task),...parts);
}
const PROTECTED=/^(main|master|develop|release.*|prod.*|production|stable|hotfix.*)$/i;
const WORKER_UID=10001;
const SAFE_GIT_ARGS=[
 '-c','safe.directory=*',
 '-c','core.hooksPath=/dev/null',
 '-c','core.fsmonitor=',
 '-c','core.sshCommand=/bin/false',
 '-c','core.askPass=/bin/false',
 '-c','core.alternateRefsCommand=',
 '-c','core.pager=cat',
 '-c','protocol.allow=never',
 '-c','credential.helper=',
];
const SAFE_GIT_ENV:NodeJS.ProcessEnv={
 PATH:process.env.PATH||'/usr/local/bin:/usr/bin:/bin',
 HOME:'/tmp',
 GIT_CONFIG_GLOBAL:'/dev/null',
 GIT_CONFIG_NOSYSTEM:'1',
 GIT_NO_LAZY_FETCH:'1',
 GIT_TERMINAL_PROMPT:'0',
 GIT_ASKPASS:'/bin/false',
 SSH_ASKPASS:'/bin/false',
 GIT_CEILING_DIRECTORIES:'/',
};

function isPathWithin(path:string,rootDir:string):boolean{
 return path===rootDir||path.startsWith(rootDir+'/');
}

/**
 * Verifies that `dir` and its `.git` directory live strictly inside the task's own `/session` or `/workspace`
 * mount (rejecting symlinks, `.git` gitfiles, and out-of-root `objects/info/alternates`) before host git runs.
 */
export function resolveConfinedGitDir(task:any,dir:string):string|null{
 const mountRoot=dir.startsWith('/workspace/')?workspaceOf(task):sessionHome(task);
 if(!existsSync(mountRoot))return null;
 let realRoot:string;
 try{realRoot=realpathSync(mountRoot);}catch{return null;}
 const hostDir=checkoutLockKey(task,dir);
 if(!existsSync(hostDir))return null;
 let realHostDir:string;
 try{
  const hst=lstatSync(hostDir);
  if(hst.isSymbolicLink()||!hst.isDirectory())return null;
  realHostDir=realpathSync(hostDir);
 }catch{return null;}
 if(!isPathWithin(realHostDir,realRoot))return null;
 const gitDir=join(realHostDir,'.git');
 let realGitDir:string;
 try{
  const gst=lstatSync(gitDir);
  if(gst.isSymbolicLink()||!gst.isDirectory())return null;
  realGitDir=realpathSync(gitDir);
 }catch{return null;}
 if(!isPathWithin(realGitDir,realRoot))return null;
 const altFile=join(realGitDir,'objects','info','alternates');
 if(existsSync(altFile)){
  try{
   const ast=lstatSync(altFile);
   if(ast.isSymbolicLink()||!ast.isFile())return null;
   const lines=readFileSync(altFile,'utf8').split(/\r?\n/);
   const objectsDir=join(realGitDir,'objects');
   for(const rawLine of lines){
    const line=rawLine.trim();
    if(!line||line.startsWith('#'))continue;
    const candidate=resolve(objectsDir,line);
    const realAlt=realpathSync(candidate);
    if(!isPathWithin(realAlt,realRoot))return null;
   }
  }catch{return null;}
 }
 return realGitDir;
}

function runConfinedGit(realGitDir:string,args:string[]):Promise<{code:number;stdout:string}>{
 const dropPriv=process.getuid?.()===0?{uid:WORKER_UID,gid:WORKER_UID}:{};
 return new Promise(res=>{
  execFile('git',[...SAFE_GIT_ARGS,'--git-dir',realGitDir,...args],{
   encoding:'utf8',
   timeout:5000,
   maxBuffer:64*1024,
   env:SAFE_GIT_ENV,
   ...dropPriv,
  },(err:any,stdout)=>{
   res({code:err?(typeof err.code==='number'?err.code:1):0,stdout:String(stdout||'')});
  });
 });
}

async function resolveHostCheckoutHead(task:any,dir:string):Promise<string|null>{
 const realGitDir=resolveConfinedGitDir(task,dir);
 if(!realGitDir)return null;
 const res=await runConfinedGit(realGitDir,['rev-parse','--verify','--quiet','HEAD^{commit}']);
 if(res.code!==0)return null;
 const oid=res.stdout.trim().toLowerCase();
 return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)?oid:null;
}

async function isFastForwardUpdate(task:any,dir:string,oldOid:string,newOid:string):Promise<boolean>{
 if(/^0+$/.test(oldOid))return true;
 const realGitDir=resolveConfinedGitDir(task,dir);
 if(!realGitDir)return false;
 const res=await runConfinedGit(realGitDir,['merge-base','--is-ancestor',oldOid,newOid]);
 return res.code===0;
}
let httpsProxy:GitHttpsProxyHandle|null=null;
let httpsStartupError:string|null=null;
let httpsTicketTtlOverrideMs:number|null=null;

export type GitHelperRunInput={
 mode:'ssh'|'https';
 action:string;
 repo:string;
 url:string;
 dir:string;
 ref:string;
 paths:string[];
 cmd:string[];
 forced:[string,string][];
 script:string;
 stdinPayload:string;
 firstArg:string;
 timeoutMs:number;
 mounts:string[];
 env:string[];
};
type GitHelperRunner=(input:GitHelperRunInput)=>Promise<{code:number,out:string}>;
let helperRunnerOverride:GitHelperRunner|null=null;

/** True when this task may push directly (non-force) to protected branches on the given host. */
export function canPushProtectedBranch(task:any,host:string):boolean{
 return host==='github'&&(ownerSpoke(task)||ownerApproved(task))&&getSetting('ownerDirectGithub',true)!==false;
}

/** Exposes current HTTPS proxy handle/error for diagnostics and local fixture tests. */
export function getGitHttpsProxyState(){
 return {
  running:!!httpsProxy,
  port:httpsProxy?.port??null,
  inFlight:httpsProxy?.inFlightCount()??0,
  activeJobs:httpsProxy?.activeJobCount()??0,
  error:httpsStartupError,
 };
}

/** Test hooks for loopback fixtures (no Docker daemon or gateway bind required). */
export function setGitHttpsProxyForTests(handle:GitHttpsProxyHandle|null,startupError:string|null=null){
 httpsProxy=handle;
 httpsStartupError=startupError;
}
export function setGitHelperRunnerForTests(runner:GitHelperRunner|null){
 helperRunnerOverride=runner;
}
export function setGitHttpsTicketTtlForTests(ttlMs:number|null){
 httpsTicketTtlOverrideMs=ttlMs;
}

export async function startGitForwarder(opts?:{httpsHost?:string,httpsPort?:number,httpsUpstreamBase?:string,maxConcurrent?:number,skipSsh?:boolean}){
 if(!opts?.skipSsh){
  if(GITLAB){const server=net.createServer(client=>{
   if(!PROXY){const up=net.connect(22,GITLAB);client.pipe(up);up.pipe(client);const close=()=>{client.destroy();up.destroy();};up.on('error',close);client.on('error',close);up.setTimeout(30000,()=>{if(!up.bytesRead)close();});return;}
   const up=net.connect(PROXY.port,PROXY.host,()=>up.write(`CONNECT ${TARGET} HTTP/1.1\r\nHost: ${TARGET}\r\n\r\n`));
   let head=Buffer.alloc(0),open=false;
   up.on('data',(d:Buffer)=>{if(open)return;head=Buffer.concat([head,d]);const end=head.indexOf('\r\n\r\n');if(end<0)return;
    if(!/^HTTP\/1\.[01] 200/.test(head.subarray(0,end).toString())){client.destroy();up.destroy();return;}
    open=true;const rest=head.subarray(end+4);if(rest.length)client.write(rest);up.pipe(client);client.pipe(up);});
   const close=()=>{client.destroy();up.destroy();};up.on('error',close);client.on('error',close);up.on('close',()=>client.destroy());client.on('close',()=>up.destroy());
   up.setTimeout(30000,()=>{if(!open)close();});
  });
  server.on('error',()=>setTimeout(()=>{ if (!server.listening) server.listen(PORT,GATEWAY); },30000).unref());
  server.listen(PORT,GATEWAY);}
  const gh=net.createServer(client=>{const up=net.connect(22,'github.com');client.pipe(up);up.pipe(client);const close=()=>{client.destroy();up.destroy();};up.on('error',close);client.on('error',close);up.setTimeout(30000,()=>{if(!up.bytesRead)close();});});
  gh.on('error',()=>{});gh.listen(GITHUB_PORT,GATEWAY);
 }

 if(!isGitHttpsEnabled()||httpsProxy)return;
 const bindHost=opts?.httpsHost||GATEWAY;
 const bindPort=opts?.httpsPort??gitHttpsPort();
 const ownerLocale=localeForUser('owner');
 try{
  httpsStartupError=null;
  httpsProxy=await startGitHttpsProxy({
   host:bindHost,
   port:bindPort,
   upstreamBase:opts?.httpsUpstreamBase,
   maxConcurrent:opts?.maxConcurrent,
   onError:(err:Error)=>{
    const msg=translate(ownerLocale,'GitHub HTTPS proxy error ({host}:{port}): {error}','GitHub HTTPS 代理错误（{host}:{port}）：{error}',{host:bindHost,port:bindPort,error:err.message});
    console.error('[git-https]',msg);
    try{event('error',msg);}catch{}
   },
  });
 }catch(err:any){
  httpsProxy=null;
  httpsStartupError=translate(ownerLocale,'GitHub HTTPS proxy failed to start ({host}:{port}): {error}','GitHub HTTPS 代理启动失败（{host}:{port}）：{error}',{host:bindHost,port:bindPort,error:String(err?.message||err)});
  console.error('[git-https]',httpsStartupError);
  try{event('error',httpsStartupError);}catch{}
  throw err;
 }
}

/** Builds the shell script executed inside the throwaway git helper container. */
export function buildHelperScript(mode:'ssh'|'https',tmp='/tmp/k'){
 const setup=mode==='ssh'
  ? `umask 077; mkdir -p ${tmp} && cat > ${tmp}/id && printf '%s' "$1" > ${tmp}/known_hosts && shift || exit 1`
  : `umask 077; mkdir -p ${tmp} && cat > ${tmp}/cred && shift || exit 1`;
 const normalizeRemote=mode==='https'
  ? `git -C "$DEST" remote set-url origin "https://github.com/$REPO.git" || exit 1`
  : ':';
 return `${setup}
umask 002
if [ "$ACTION" = sync ]; then
 if [ -d "$DEST/.git" ]; then
  cd "$DEST" && git fetch --prune "$URL" '+refs/heads/*:refs/remotes/origin/*' || exit $?
  ${normalizeRemote}
  if [ -n "$REF" ]; then
   T="refs/remotes/origin/$REF"
  else
   branch=$(git ls-remote --symref -- "$URL" HEAD | awk '$1=="ref:" && $3=="HEAD" {sub(/^refs\\/heads\\//, "", $2); print $2; exit}')
   [ -n "$branch" ] && git remote set-head origin "$branch" || exit 1
   T=refs/remotes/origin/HEAD
  fi
  git checkout -q -f --detach "$T" && git clean -fdq && echo "updated: $(git log -1 --format='%h %cd %s' --date=iso)"
 else
  mkdir -p "$(dirname "$DEST")" && git clone \${REF:+--branch "$REF"} -- "$URL" "$DEST" && cd "$DEST" || exit 1
  ${normalizeRemote}
  echo "cloned: $(git log -1 --format='%h %cd %s' --date=iso)"
 fi
 exit $?
fi
[ "$ACTION" = clone ] && mkdir -p "$(dirname "$DEST")"
git "$@" || exit $?
if [ "$ACTION" = clone ]; then
 # Partial clones may need the internal transport to fetch missing blobs.
 status=0
 if [ -n "$PATHS" ]; then
  (cd "$DEST" && printf '%s\\n' "$PATHS" | git sparse-checkout set --cone --stdin && git checkout -q) || status=$?
 fi
 ${normalizeRemote}
 exit "$status"
fi`;
}

/** Re-loads the live task record (when present in DB) and verifies it is still actively running after waiting on a lock. */
function reloadActiveTask(w:any){
 const live:any=w.task_id?db.prepare('SELECT * FROM tasks WHERE id=?').get(w.task_id):null;
 if(!live || live.status!=='running' || live.space_id!==w.space_id ||
    (w.task?.attempts!=null && live.attempts!==w.task.attempts) ||
    (w.token && !db.prepare('SELECT 1 FROM worker_tokens WHERE token=? AND task_id=? AND expires>?').get(w.token,w.task_id,Date.now()))){
  const ownerLocale=localeForUser('owner');
  throw Object.assign(new Error(translate(ownerLocale,'Task {id} is no longer active ({status}); git operation aborted','任务 {id} 已不再运行（{status}），已中止 git 操作',{id:String(w.task_id).slice(0,8),status:live?.status??'missing'})),{statusCode:409});
 }
 const origin=taskOrigin(live);
 requireConnection(live,origin);
 requireCurrentMembership(live,origin);
 if(origin.platform==='web')requireWebTaskAccess(live,origin);
 return effectiveTask(live);
}

export async function gitRemoteTool(w:any,b:any){
 const host=String(b.host||'gitlab');const H=HOSTS[host];if(!Object.hasOwn(HOSTS,host))throw Object.assign(new Error('host 只能是 gitlab 或 github'),{statusCode:400});const KEYS=H.keys;
 if(host==='gitlab'&&!GITLAB)throw Object.assign(new Error('未配置 GitLab 主机（profile.gitlab.host）'),{statusCode:409});
 const action=String(b.action||''),repo=String(b.repo||'').replace(/^\/+|\.git$/g,'');
 if(!['clone','sync','fetch','push','ls-remote'].includes(action))throw Object.assign(new Error('action 只能是 clone、sync、fetch、push、ls-remote'),{statusCode:400});
 const hasSshKey=existsSync(join(KEYS,'id_ed25519'));
 // Read-only HTTPS fallback (HERALD_GIT_HTTPS) and HTTPS push (HERALD_GIT_HTTPS_PUSH) are separately opt-in.
 const useHttps=!hasSshKey&&host==='github'&&(action==='push'?isGitHttpsPushEnabled():isGitHttpsEnabled());
 if(!hasSshKey&&!useHttps)throw Object.assign(new Error(`${host==='github'?'GitHub':'GitLab'} SSH 密钥未配置`),{statusCode:409});
 const repoRe=host==='github'?/^[\w.-]+\/[\w.-]+$/:/^[\w.-]+(\/[\w.-]+)+$/;
 if(!repoRe.test(repo)||repo.split('/').some(segment=>segment==='.'||segment.includes('..')))throw Object.assign(new Error(host==='github'?'GitHub repo 形如 owner/repo':'repo 形如 group/project 或 group/sub/project'),{statusCode:400});
 // sync keeps one long-lived copy per space under /workspace/repos; other actions default to the session.
 const dir=action==='sync'?`/workspace/repos/${repo}`:typeof b.dir==='string'?b.dir.replace(/\/+$/,''):`/session/git/${repo.split('/').pop()}`;
 if(!/^\/(session|workspace)(\/[\w.@+-]+)+$/.test(dir)||dir.includes('..'))throw Object.assign(new Error('dir 必须在 /session 或 /workspace 下'),{statusCode:400});
 if(action!=='sync'&&dir.startsWith('/workspace')&&w.task.mode!=='work')throw Object.assign(new Error('问答任务的 /workspace 只读，请用 /session 下的目录'),{statusCode:403});
 const ref=b.ref!==undefined?String(b.ref):'';if(ref&&!/^[\w./-]{1,200}$/.test(ref)||ref.includes('..'))throw Object.assign(new Error('ref 不合法'),{statusCode:400});
 const filter=b.filter?String(b.filter):'';if(filter&&!/^(blob:none|blob:limit=\d+[kmg]?|tree:0)$/.test(filter))throw Object.assign(new Error('filter 只支持 blob:none、blob:limit=<大小>、tree:0'),{statusCode:400});
 const paths=Array.isArray(b.paths)?b.paths.map(String):[];if(paths.length>50||paths.some((x:string)=>!/^[\w.@+/-]{1,200}$/.test(x)||x.includes('..')||x.startsWith('/')))throw Object.assign(new Error('paths 为仓库内的相对目录列表'),{statusCode:400});

 const ownerLocale=localeForUser('owner');
 let isProtected=false;
 if(action==='push'){
  // Pushing uses the owner's identity: authorised work only, never forced. GitHub HTTPS push uses the owner's host
  // token and therefore requires ownerReleased (matching core/tools/github.ts; never delegated).
  if(!authorizedWork(w.task)||(useHttps&&!ownerReleased(w.task)))throw Object.assign(new Error(`push 只在${OWNER}授权的工作中执行`),{statusCode:403});
  if(!ref)throw Object.assign(new Error('push 需要指定目标分支（ref）'),{statusCode:400});
  if(ref.startsWith('/')||ref.endsWith('/')||ref.includes('//')||ref.split('/').some(s=>s==='.'||s.endsWith('.lock')))throw Object.assign(new Error('ref 不合法'),{statusCode:400});
  isProtected=PROTECTED.test(ref);
  if(isProtected&&!canPushProtectedBranch(w.task,host))throw Object.assign(new Error('不能推送到 main/master/release/prod 等受保护分支；请推功能分支并走 MR/PR（本人 GitHub 任务在开启 ownerDirectGithub 时可直推）'),{statusCode:403});
  if(useHttps&&!resolveGithubToken('/repos/'+repo))throw Object.assign(new Error(translate(ownerLocale,'GitHub token is not configured','GitHub 令牌未配置')),{statusCode:409});
 }

 if(useHttps&&!httpsProxy){
  throw Object.assign(new Error(httpsStartupError||translate(ownerLocale,'GitHub HTTPS proxy is not running','GitHub HTTPS 代理未启动')),{statusCode:503});
 }

 const timeoutMs=Math.min(3600,Math.max(30,Number(b.timeoutSeconds)||900))*1000;
 const lockKey=action==='ls-remote'?null:checkoutLockKey(w.task,dir);
 const previous=lockKey?locks.get(lockKey):undefined;

 const exec1=async ():Promise<{code:number,out:string,proxyOrigin:string,secrets:(string|null|undefined)[]}>=>{
  // Acquire the repo lock first, then recheck task status/authorization and issue a fresh short-lived job ticket.
  const liveTask=reloadActiveTask(w);
  if (lockKey && checkoutLockKey(liveTask,dir)!==lockKey) {
   throw Object.assign(new Error(translate(ownerLocale,'The checkout location changed.','工作目录已变化。')),{statusCode:409});
  }
  if (action!=='sync' && dir.startsWith('/workspace/') && liveTask.mode!=='work') {
   throw Object.assign(new Error(translate(ownerLocale,'The workspace is now read-only.','当前工作区已变为只读。')),{statusCode:403});
  }
  if (action==='push' && (!authorizedWork(liveTask) || (useHttps && !ownerReleased(liveTask)) || (isProtected && !canPushProtectedBranch(liveTask,host))))
   throw Object.assign(new Error(translate(ownerLocale,'Push authorization changed.','推送授权已变化。')),{statusCode:403});
  let httpsLease:{jobToken:string,release:()=>void}|null=null;
  let githubToken:string|null=null;
  let proxyOrigin='';
  let url=`ssh://git@${GATEWAY}:${H.port}/${repo}.git`;

  if(useHttps){
   if(!httpsProxy){
    throw Object.assign(new Error(httpsStartupError||translate(ownerLocale,'GitHub HTTPS proxy is not running','GitHub HTTPS 代理未启动')),{statusCode:503});
   }
   const repoOwner=repo.split('/')[0];
   const allowWrite=action==='push';
   const canUseAuth=allowWrite?ownerReleased(liveTask):canReadPrivateGithubRepo(liveTask,repoOwner);
   githubToken=canUseAuth?resolveGithubToken('/repos/'+repo):null;
   if(allowWrite&&!githubToken){
    throw Object.assign(new Error(translate(ownerLocale,'GitHub token is not configured','GitHub 令牌未配置')),{statusCode:409});
   }
   let writeConstraint:HttpsWriteConstraint|undefined;
   if(allowWrite){
    const expectedNewOid=await resolveHostCheckoutHead(liveTask,dir);
    if(!expectedNewOid){
     throw Object.assign(new Error(translate(ownerLocale,'Cannot resolve local HEAD commit for push.','无法解析本地仓库的 HEAD 提交，已中止推送。')),{statusCode:400});
    }
    writeConstraint={
     ref:`refs/heads/${ref}`,
     expectedNewOid,
     verifyUpdate:({oldOid,newOid})=>isFastForwardUpdate(liveTask,dir,oldOid,newOid),
    };
   }
   proxyOrigin=`http://${httpsProxy.host}:${httpsProxy.port}`;
   url=`${proxyOrigin}/${repo}.git`;
   httpsLease=httpsProxy.registerJob({
    repo,
    canUseAuth,
    githubToken,
    write:writeConstraint,
    authorized:()=>{
     const current=reloadActiveTask(w);
     if(current.mode!==liveTask.mode || current.attempts!==liveTask.attempts || (lockKey && checkoutLockKey(current,dir)!==lockKey)) return false;
     if(allowWrite){
      return ownerReleased(current)
       && (!isProtected || canPushProtectedBranch(current,host))
       && resolveGithubToken('/repos/'+repo)===githubToken;
     }
     return !canUseAuth || canReadPrivateGithubRepo(current,repoOwner);
    },
    ttlMs:httpsTicketTtlOverrideMs??(timeoutMs+30_000),
   });
  }

  try{
   let cmd:string[]=[];
   if(action==='clone')cmd=['clone',...(b.depth?['--depth',String(Math.max(1,Math.min(10000,Number(b.depth)||1)))]:[]),...(ref?['--branch',ref]:[]),...(filter?[`--filter=${filter}`]:[]),...(paths.length?['--no-checkout']:[]),'--',url,dir];
   else if(action==='ls-remote')cmd=['ls-remote','--',url,...(ref?[ref]:[])];
   else if(action==='fetch')cmd=['-C',dir,'fetch','--',url,ref?`+refs/heads/${ref}:refs/remotes/origin/${ref}`:'+refs/heads/*:refs/remotes/origin/*'];
   else if(action==='push')cmd=['-C',dir,'push','--',url,`HEAD:refs/heads/${ref}`];

   const tmp='/tmp/k';
   const ssh=`ssh -i ${tmp}/id -o IdentitiesOnly=yes -o UserKnownHostsFile=${tmp}/known_hosts -o HostKeyAlias=${H.alias} -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=30`;
   const forced:[string,string][]=useHttps
    ? buildHttpsGitConfig(`${tmp}/cred`)
    : [['core.hooksPath','/dev/null'],['core.fsmonitor',''],['protocol.allow','never'],['protocol.ssh.allow','always'],['safe.directory','*'],['core.sshCommand',ssh],['credential.helper','']];
   const env=[
    '-e','HOME=/tmp',
    ...(useHttps?[]:['-e',`GIT_SSH_COMMAND=${ssh}`]),
    '-e','GIT_CONFIG_GLOBAL=/dev/null','-e','GIT_CONFIG_NOSYSTEM=1','-e','GIT_TERMINAL_PROMPT=0','-e','GIT_ASKPASS=/bin/false','-e','SSH_ASKPASS=/bin/false',
    '-e',`GIT_CONFIG_COUNT=${forced.length}`,...forced.flatMap(([k,v],n)=>['-e',`GIT_CONFIG_KEY_${n}=${k}`,'-e',`GIT_CONFIG_VALUE_${n}=${v}`]),
    '-e',`ACTION=${action}`,'-e',`URL=${url}`,'-e',`REPO=${repo}`,'-e',`DEST=${dir}`,'-e',`REF=${ref}`,'-e',`PATHS=${paths.join('\n')}`,
   ];
   const stdinPayload=useHttps?httpsLease!.jobToken:readFileSync(join(KEYS,'id_ed25519'),'utf8');
   const firstArg=useHttps?'':(existsSync(join(KEYS,'known_hosts'))?readFileSync(join(KEYS,'known_hosts'),'utf8'):'');
   const mounts=['-v',`${sessionHome(liveTask)}:/session:rw`,'-v',`${workspaceOf(liveTask)}:/workspace:${liveTask.mode==='work'||action==='sync'?'rw':'ro'}`];
   const script=buildHelperScript(useHttps?'https':'ssh',tmp);

   let res:{code:number,out:string};
   if(helperRunnerOverride){
    res=await helperRunnerOverride({mode:useHttps?'https':'ssh',action,repo,url,dir,ref,paths,cmd,forced,script,stdinPayload,firstArg,timeoutMs,mounts,env});
   }else{
    // --init so a timeout's SIGTERM actually ends git (sh as PID 1 would ignore it); a stuck container is removed by name.
    const name=instance.prefix+'-git-'+randomBytes(6).toString('hex');
    res=await new Promise<{code:number,out:string}>(resolve=>{const p=execFile('docker',['run','--rm','-i','--init','--name',name,'--network',instance.netInternal,'--read-only','--tmpfs','/tmp:rw,noexec,mode=1777,size=64m','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','128','--memory','1g','--cpus','1',...mounts,...env,'herald-git:1','sh','-c',script,'sh',firstArg,...cmd],{timeout:timeoutMs,maxBuffer:8*1024*1024},(e:any,stdout,stderr)=>{if(e?.killed)execFile('docker',['rm','-f',name],()=>{});resolve({code:e?(e.code??1):0,out:`${stdout}${stderr?'\n'+stderr:''}`.split(stdinPayload).join('[redacted]')});});p.stdin?.on('error',()=>p.kill());p.stdin?.end(stdinPayload);});
   }
   return {...res,proxyOrigin,secrets:[httpsLease?.jobToken,githubToken]};
  }finally{
   httpsLease?.release();
  }
 };

 const job=(previous||Promise.resolve()).catch(()=>{}).then(exec1);
 if(lockKey){
  locks.set(lockKey,job);
  const releaseLock=()=>{if(locks.get(lockKey)===job)locks.delete(lockKey);};
  void job.then(releaseLock,releaseLock);
 }
 const started=Date.now(),r=await job;
 if(action==='push'&&isProtected&&r.code===0){
  const locale = localeForUser('owner');
  event('github',translate(locale, 'Owner task pushed directly to protected GitHub branch {repo}@{ref}',
   '本人任务直推 GitHub 受保护分支 {repo}@{ref}', {repo,ref}),w.space_id,w.task_id);
  enqueue(ownerInbox(),translate(locale, '{agent} pushed directly to GitHub branch {repo} → {ref} (owner task {id})',
   '本人任务直推 GitHub 分支：{repo} → {ref}（任务 {id}，{agent}）', {repo,ref,id:w.task_id.slice(0,8),agent:AGENT}),{kind:'notice',taskId:w.task_id});
 }
 const cleanOut=useHttps
  ? sanitizeHttpsGitOutput(r.out,r.proxyOrigin,r.secrets)
  : r.out.replace(new RegExp(`ssh://git@${GATEWAY.replace(/\./g,'\\.')}:2222/`,'g'),`git@${GITLAB}:`).replace(new RegExp(`ssh://git@${GATEWAY.replace(/\./g,'\\.')}:2223/`,'g'),'git@github.com:');
 return {exitCode:r.code,elapsedSeconds:Math.round((Date.now()-started)/1000),repo,dir:action==='ls-remote'?undefined:dir,output:cleanOut.replace(/^\*\*.*$/gm,'').trim().slice(-30000)};
}
