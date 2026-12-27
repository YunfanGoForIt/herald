// Background upkeep: idle compaction, knowledge distillation, library upkeep, morning brief, snapshots, reminders and
import {expireApprovals} from '../access/approvals.ts';
import {grantDigest} from '../access/grants.ts';
// expiry of work requests nobody approved.
// Entry points: scheduledMaintenance() (the 30 s maintenance tick), snapshot() (database copy + file archive),
// useSaveDoc()/saveDoc (the document saver the main process injects at startup).
import {event} from '../store.ts';
import {exec,hasActiveWorkers,kick,quiescent,running,spaceInit,taskCreate} from './scheduler.ts';
import {collabSettings,db,getSetting,now,root,rotateSession,sessionContainsTest,setSetting} from '../store.ts';
import {available,canRunTasks,harnessOf,mainHarness} from '../harness.ts';
import {chmodSync,existsSync,readdirSync,renameSync,rmSync,statSync,statfsSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {queuePrivateBrief} from '../conversation/connectors.ts';
import {sweepRequests} from '../broker/desk.ts';
import {dataDirs} from '../extensions.ts';
import {backupFiles} from './backup-files.ts';
import {cacheDir,cachePool,cachePools} from './dep-cache.ts';
import {pruneTempDownloads} from '../api/artifacts.ts';
import {verifyLibraryBackup} from '../knowledge/kb.ts';
import {AGENT, localTime, tzOffset} from '../profile.mjs';
import {compactInstructions,distillPrompt,librarianPrompt} from '../../prompts/tasks.mjs';
import {chatTag, spokenResult} from '../knowledge/memory.ts';

// Document saver supplied by the main process at startup (used for the morning brief and by broker tools).
export let saveDoc:(p:any,id?:string)=>any;
export function useSaveDoc(fn:(p:any,id?:string)=>any){saveDoc=fn;}
// The primary workspace (profile.scenes[].main), named so the model files primary workspace knowledge there.

// Past this age the conversation's 1-hour prompt cache is gone (see distill()).
const DISTILL_CACHE_MS=55*60e3;
// At most this many idle sessions are queued by the one-time distillation backlog.
const BACKLOG_MAX=12;

const SQL_DISTILL_ACTIVE="SELECT id FROM tasks WHERE mode='distill' AND status IN ('queued','running')";
const SQL_DISTILL_TASKS="SELECT id,mode,title,origin,taint,usage,result,executor FROM tasks WHERE session_key=? AND mode!='distill' AND updated>? ORDER BY updated";

// Output tokens recorded in a task's usage; 0 when the usage is missing or unreadable.
const outputTokens=(t:any)=>{try{return JSON.parse(t.usage).total?.output_tokens||0;}catch{return 0;}};
const taintLabels=(t:any)=>{try{return JSON.parse(t.taint||'[]');}catch{return [];}};

async function distill(sessionKey:string,space:string,last:string){
 if(space==='guest')return false; // friends' one-off requests: nothing to file, and their sessions stay private
 // The pass resumes the conversation to read it from the prompt cache (1-hour TTL). Past ~55 minutes the cache is gone and
 // the pass would re-write the whole context at full price: skip it.
 if(Date.now()-Date.parse(last)>DISTILL_CACHE_MS)return false;

 const ranOn=(db.prepare(SQL_LAST_EXECUTOR).get(sessionKey) as any)?.executor;
 if(harnessOf(ranOn)?.nativeMemory&&!collabSettings().distillNative)return false;
 const state=getSetting('distilled',{});
 if(state[sessionKey]===last)return false;
 if(db.prepare(SQL_DISTILL_ACTIVE).get())return true;
 state[sessionKey]=last;
 setSetting('distilled',state);
 // The distiller resumes the entire native session, including earlier turns outside this query's time range.
 if(sessionContainsTest(sessionKey))return false;
 const tasks=db.prepare(SQL_DISTILL_TASKS).all(sessionKey,state['@'+sessionKey]||'') as any[];
 state['@'+sessionKey]=last;
 setSetting('distilled',state);
 const output=tasks.reduce((n,t)=>n+outputTokens(t),0);
 // Worth a distillation pass only when the conversation produced real content (a pass re-reads the whole context).
 // Answers sent with send_message before a "[静默]" result count too (spokenResult).
 const said=tasks.filter(t=>spokenResult(t).length>=40&&!/^\s*\[静默\]\s*$/.test(spokenResult(t)));
 // Kept low: with higher thresholds most conversations with real answers were never filed, and what Herald was told
 // in them was forgotten at the next session. A pass with nothing to file costs one cached read.
 const substantive=output>=3000
  ||said.length>=2
  ||tasks.some(t=>said.includes(t)&&outputTokens(t)>=1200);
 if(!tasks.length||!substantive)return false;
 const lastTask=tasks[tasks.length-1];
 const labels=[...new Set(tasks.flatMap(taintLabels))];
 // The pass runs on the executor that holds this conversation's session, so it reviews the turns that happened there.
 const id=await taskCreate(
  space,
  '整理知识：'+String(lastTask.title).replace(/^旁听：/,'').slice(0,40),
  distillPrompt+profileHint(JSON.parse(lastTask.origin||'{}')),
  'distill',
  {...JSON.parse(lastTask.origin),executor:harnessOf(lastTask.executor)?lastTask.executor:undefined},
  true,
  sessionKey,
 );
 db.prepare('UPDATE tasks SET taint=? WHERE id=?').run(JSON.stringify(labels),id);
 return true;
}

// The chat's profile page (memory.ts chatProfile): the pass keeps it current.
function profileHint(o:any){
 if(!o.chatId||o.isPrivate)return '';
 const chat:any=db.prepare('SELECT name FROM chats WHERE app_id=? AND chat_id=?').get(o.appId,o.chatId);
 const name=String(chat?.name||'').replace(/[\/\\]/g,' ').trim()||o.chatId;
 return `\n\n本群档案：path chats/${name}.md，tags 里必须有 ${chatTag(o.chatId)}（系统靠它把档案附在本群每条消息前）。没有就新建，有就更新：这个群对应的项目和产品、代码仓库和线上源码、部署位置、各人负责什么、定下来的规矩和被纠正过的事实（写明日期）。只写长期有效的，控制在 40 行内；被推翻的旧说法直接改掉。`;
}
const SQL_IDLE_SESSIONS="SELECT session_key key,space_id space,MAX(updated) last FROM tasks WHERE session_key IS NOT NULL AND executor!='' AND mode!='distill' GROUP BY session_key HAVING last BETWEEN ? AND ?";
const SQL_LAST_EXECUTOR="SELECT executor FROM tasks WHERE session_key=? AND mode!='distill' ORDER BY updated DESC LIMIT 1";
const SQL_SESSION_OPEN_TASK="SELECT id FROM tasks WHERE session_key=? AND status IN ('queued','scheduled','running','awaiting_approval')";
const SQL_LATEST_USAGE="SELECT usage,mode FROM tasks WHERE session_key=? AND usage IS NOT NULL ORDER BY updated DESC LIMIT 1";
const SQL_DISTILLED_AFTER="SELECT id FROM tasks WHERE session_key=? AND mode='distill' AND status='complete' AND updated>?";

// A session is busy while a process runs it or it has a task still open.
function sessionBusy(sessionKey:string){
 return [...running.values()].some((p:any)=>p.sessionKey===sessionKey)
  ||db.prepare(SQL_SESSION_OPEN_TASK).get(sessionKey);
}

// Idle compaction: ~50 min after a session's last turn the 1h prompt cache is still warm, so /compact is cheap; short sessions are left alone.
async function idleCompaction(){
 // Knowledge distillation runs for every harness's idle conversations; compaction (the harness summarising its own
 // session) only for harnesses that can, while they are available.
 const st=collabSettings();
 if(!st.compactMinutes||!canRunTasks())return;
 // A full house no longer skips the window: the distill pass queues (the scheduler starts it when a slot frees);
 // only the compaction itself, which runs here and now, waits for a free slot.
 const busy=running.size>=st.maxParallel||[...running.keys()].some(k=>k.startsWith('compact:'));
 const done=getSetting('compacted',{});
 const lo=new Date(Date.now()-(st.compactMinutes+8)*60000).toISOString();
 const hi=new Date(Date.now()-st.compactMinutes*60000).toISOString();
 for(const r of db.prepare(SQL_IDLE_SESSIONS).all(lo,hi) as any[]){
  const lastExec=(db.prepare(SQL_LAST_EXECUTOR).get(r.key) as any)?.executor;
  if(done[r.key]===r.last||sessionBusy(r.key))continue;
  // Before the summary replaces the conversation, the same session writes what is worth keeping into the knowledge library.
  // Don't starve other idle sessions out of their warm cache window while one distill is queued or running.
  if(await distill(r.key,r.space,r.last))continue;
  if(busy)return;
  const h=harnessOf(lastExec);
  if(r.key.includes('~')||!h?.compact||!available(h.id)){
   done[r.key]=r.last;
   setSetting('compacted',done);
   continue;
  }
  const latest:any=db.prepare(SQL_LATEST_USAGE).get(r.key);
  const ctx=Number(latest&&JSON.parse(latest.usage).contextTokens)||0;
  done[r.key]=r.last;
  setSetting('compacted',done);
  if(ctx<st.compactMinTokens)continue;

  if(db.prepare(SQL_DISTILLED_AFTER).get(r.key,r.last))continue;
  const p:any=h.compact({
   sessionKey:r.key,
   space:r.space,
   mode:latest?.mode||'qa',
   instructions:compactInstructions,
   maxOutputTokens:st.maxOutputTokens,
   onDone:ok=>{
    running.delete('compact:'+r.key);
    event('progress',ok?`闲时压缩会话上下文：约 ${Math.round(ctx/1000)}k token 已整理为摘要`:'闲时压缩未完成，保留原会话',r.space);
    void spaceInit(r.space).catch(()=>{});
   },
  });
  Object.assign(p,{executor:h.id,sessionKey:r.key,space:r.space,background:true});
  running.set('compact:'+r.key,p);
  return;
 }
}

const SQL_DISTILL_PENDING="SELECT id FROM tasks WHERE mode='distill' AND status IN ('queued','running','awaiting_approval')";
const SQL_LIBRARY_SCOPES="SELECT space_id scope,MAX(updated) changed,COUNT(*) n FROM documents WHERE kind='page' AND path IS NOT NULL GROUP BY space_id";

// Daily (and once at start): one scope at a time, only scopes that changed since their last pass.
async function librarian(){
 if(!canRunTasks())return;
 if(db.prepare(SQL_DISTILL_PENDING).get())return;
 const st=getSetting('librarian',{});
 const day=localTime(new Date(),10);
 const hour=Number(localTime(new Date(),13).slice(11));
 if(st.day===day&&st.started)return;
 if(st.day&&st.day!==day&&hour<4)return;
 if(st.day!==day){st.day=day;st.done=[];st.started=false;}
 for(const row of db.prepare(SQL_LIBRARY_SCOPES).all() as any[]){
  if(st.done.includes(row.scope)||row.n<2||(st.seen?.[row.scope]&&st.seen[row.scope]>=row.changed))continue;
  st.done.push(row.scope);
  st.seen={...(st.seen||{}),[row.scope]:now()};
  setSetting('librarian',st);
  if(row.scope==='shared')continue;
  const space=row.scope;
  const origin=space==='private'?{platform:'dashboard'}:{platform:'system',configSpace:space};
  const id=await taskCreate(space,'整理知识库：'+row.scope,librarianPrompt(row.scope),'distill',origin,true,`kb-${row.scope}-${day}`);
  db.prepare('UPDATE tasks SET taint=? WHERE id=?').run(JSON.stringify([space==='private'?'private':space]),id);
  return;
 }
 st.started=true;
 setSetting('librarian',st);
}

const SQL_BACKLOG_SESSIONS="SELECT session_key key,space_id space,MAX(updated) last FROM tasks WHERE session_key IS NOT NULL AND executor!='' AND mode!='distill' GROUP BY session_key HAVING last BETWEEN ? AND ? ORDER BY last DESC";

// One-time: sessions that went idle before knowledge distillation existed are distilled once, newest first.
async function distillBacklog(){
 if(getSetting('distillBackfill',null)||!available(mainHarness()))return;
 setSetting('distillBackfill',now());
 const from=new Date(Date.now()-86400e3).toISOString();
 const to=new Date(Date.now()-60*60e3).toISOString();
 const rows=db.prepare(SQL_BACKLOG_SESSIONS).all(from,to) as any[];
 let n=0;
 for(const r of rows){
  if(n>=BACKLOG_MAX)break;
  if(await distill(r.key,r.space,r.last).catch(()=>false))n++;
 }
 if(n)event('progress',`知识库补整理：${n} 个会话已排队`,null);
}

// Runs every 30 s; a pass that takes longer (a snapshot, a slow spaceInit) is not started twice.
let maintaining=false;
export async function scheduledMaintenance(){
 if(maintaining)return;
 maintaining=true;
 try{await maintenancePass();}finally{maintaining=false;}
}
async function maintenancePass(){
 diskWatch();
 try{watchRules();}catch(e:any){event('error','任务巡检失败：'+String(e?.message).slice(0,200));}
 try{sweepRequests();}catch(e:any){event('error','待批准请求的提醒/过期处理失败：'+String(e?.message).slice(0,200));}
 try{expireApprovals();}catch(e:any){event('error','操作审批过期处理失败：'+String(e?.message).slice(0,200));}
 await distillBacklog().catch(e=>event('error','知识库补整理失败：'+String(e?.message).slice(0,200)));
 await librarian().catch(e=>event('error','知识库维护失败：'+String(e?.message).slice(0,200)));
 await idleCompaction().catch(e=>event('error','闲时压缩调度失败：'+String(e?.message).slice(0,200)));
 const stamp=localTime(new Date(),16),day=stamp.slice(0,10),time=stamp.slice(11);
 if(time>=getSetting('preferences').briefTime&&getSetting('lastBrief')!==day)dailyBrief(day);
 if(time>='03:00'&&getSetting('lastSnapshot')!==day&&!hasActiveWorkers()){
  await quiescent(()=>snapshot('daily-'+day));
  setSetting('lastSnapshot',day);
 }

 if(time>='05:00'&&getSetting('lastRuleTidy')!==day){
  setSetting('lastRuleTidy',day);
  await tidyRules().catch(e=>event('error','长期规则整理失败：'+String(e?.message).slice(0,200)));
 }
 // After the night's snapshot: scratch of sessions idle for two weeks, of superseded generations after a day.
 if(time>='04:00'&&getSetting('lastSessionSweep')!==day){
  setSetting('lastSessionSweep',day);
  await sweepSessionScratch().catch(e=>event('error','会话临时文件清理失败：'+String(e?.message).slice(0,200)));
  await sweepGuestInbox().catch(e=>event('error','访客 inbox 临时文件清理失败：'+String(e?.message).slice(0,200)));
  await sweepAgyHomes().catch(e=>event('error','Antigravity 会话缓存清理失败：'+String(e?.message).slice(0,200)));
  try{pruneTempDownloads();}catch(e:any){event('error','过期临时下载链接清理失败：'+String(e?.message).slice(0,200));}
  await trimDepCaches().catch(e=>event('error','共享依赖缓存清理失败：'+String(e?.message).slice(0,200)));
 }
}

const RULES_TIDY_MIN=10;
async function tidyRules(){
 const rules=getSetting('ownerRules',[])||[];
 if(rules.length<RULES_TIDY_MIN||!available(mainHarness()))return;
 const prompt=[`整理${'本人'}的长期规则（现有 ${rules.length} 条，上限 120）。用 owner_config action=list 看全部规则，然后：`,
  '1) 意思相同或相近、范围相同的合并成一条：rule_add 合并后的新规则，replaces 填被合并的规则编号（范围自动沿用，旧的同时删掉；保留最新的说法和日期）；',
  '2) 已被后来的规则取代、或明确写了已过期日期的，rule_remove；',
  '3) 拿不准的不动，不改变任何规则的意思，不新增原来没有的要求。',
  '不要发任何消息。最后只回一句：合并了几条、删了几条；没有要改的回「[静默]」。'].join('\n');
 await taskCreate('private','整理长期规则',prompt,'work',{platform:'dashboard',background:true,internal:'rule-tidy'},true);
 kick();
}

// The brief as a card: counts first, then what needs him (stuck, failed, waiting for approval), the rest folded away.
// A plain-text brief buries the few items that need him among many finished ones.
const STATUS_ZH:Record<string,string>={complete:'完成',blocked:'卡住',failed:'失败',awaiting_approval:'等批准',running:'进行中',queued:'排队',scheduled:'定时',paused:'暂停',cancelled:'取消'};
const NEEDS_OWNER=['blocked','failed','awaiting_approval'];
const BRIEF_LINES=12;
const BRIEF_TITLE_CHARS=60;
const BRIEF_ERROR_CHARS=60;
const briefItem=(t:any)=>`${t.title.slice(0,BRIEF_TITLE_CHARS)}（${STATUS_ZH[t.status]||t.status}）`;
function briefCard(day:string,work:any[],granted:string){
 const count=(xs:string[])=>work.filter(t=>xs.includes(t.status)).length;
 const attention=work.filter(t=>NEEDS_OWNER.includes(t.status));
 const rest=work.filter(t=>!NEEDS_OWNER.includes(t.status));
 const lines=attention.slice(0,BRIEF_LINES).map(t=>`- ${briefItem(t)}${t.error?`：${t.error.replace(/\s+/g,' ').slice(0,BRIEF_ERROR_CHARS)}`:''}`);
 if(attention.length>BRIEF_LINES)lines.push(`- 还有 ${attention.length-BRIEF_LINES} 项没列出`);
 const fields=[
  {label:'完成',value:String(count(['complete']))},
  {label:'卡住或失败',value:String(count(['blocked','failed']))},
  {label:'等你批准',value:String(count(['awaiting_approval']))},
  {label:'其他',value:String(work.length-count(['complete','blocked','failed','awaiting_approval']))},
 ];
 return {
  title:`每日简报 · ${day.slice(5)}`,tone:'info' as const,fields,
  lines:[...(lines.length?['**需要你看的**',...lines]:['没有卡住或等你的事。']),...(granted?[`**预先授权放行**：${granted}`]:[])],
  more:rest.length?{title:`其余 ${rest.length} 项`,lines:rest.map(t=>`- ${briefItem(t)}`)}:undefined,
 };
}

// The owner's morning brief: today's dashboard requests, blocked or awaiting-approval tasks, work tasks and the uses of
// his standing grants.
function dailyBrief(day:string){
 const since=new Date(Date.parse(day+'T00:00:00Z')-tzOffset()*60e3).toISOString();
 const tasks:any[]=db.prepare('SELECT title,status,result,error,space_id,origin,mode,executor FROM tasks WHERE updated>=? ORDER BY updated').all(since) as any[];
 const work=tasks
  .filter(t=>!JSON.parse(t.origin||'{}').test)

  .filter(t=>t.executor!=='direct'||['blocked','awaiting_approval'].includes(t.status))
  .filter(t=>JSON.parse(t.origin||'{}').platform==='dashboard'||['blocked','awaiting_approval'].includes(t.status)||t.mode==='work');
 const lines=work.map(t=>`- ${t.title}（${t.status}）${t.error?`：${t.error.slice(0,120)}`:''}`);
 // What his standing grants let through, one line, so nothing they allowed goes unseen.
 const granted=grantDigest();
 if(granted)lines.push('- '+granted);
 const body=lines.join('\n');
 if(lines.length){
  saveDoc({spaceId:'private',title:`每日简报 · ${day}`,body,source:`${AGENT} 任务状态记录`});
  queuePrivateBrief(`${AGENT} 每日简报 · ${day}\n${body}`,briefCard(day,work,granted));
 }
 setSetting('lastBrief',day);
}

// File archives are large: a few of them can fill the disk, leave the tar half-written, skip the pruning after it and
// fail every task. Keep at most KEEP_ARCHIVES completed archives, never deleting the last good one before a new one lands.
const KEEP_ARCHIVES=1;
// Database copies (.sqlite) are kept for this many snapshots.
const KEEP_DB_COPIES=7;
// Rebuildable per-session clutter (venvs, package caches, browsers, Lean .lake/.elan) is most of the bulk and never needed back.
const ARCHIVE_EXCLUDES=['.cache','node_modules','site-packages','__pycache__','.uvcache','uvcache','.uvc','ms-playwright','.lake','.elan','pydeps-build','.venv','venv','venv_*'];

const GUEST_ARCHIVE_EXCLUDES=['--exclude=spaces/guest/workspace'];

const SESSION_KEEP_DIRS=new Set(['trace','harness','codex']);
const SESSION_FILE_MAX=50*1024*1024;
function sessionMemory(dir:string,rel:string):string[]{
 const out:string[]=[];
 for(const e of readdirSync(dir,{withFileTypes:true})){
  const p=join(dir,e.name);
  if(e.isDirectory()&&SESSION_KEEP_DIRS.has(e.name))out.push(rel+'/'+e.name);
  else if(e.isFile()&&statSync(p).size<=SESSION_FILE_MAX)out.push(rel+'/'+e.name);
 }
 return out;
}

const SESSION_IDLE_DAYS=14;

const SUPERSEDED_IDLE_DAYS=1;
const GENERATION=/-[gr](\d+)$/;
function generationOf(name:string){
 let rest=name.split('~')[0];
 const gens:number[]=[];
 for(let m=rest.match(GENERATION);m;m=rest.match(GENERATION)){
  gens.unshift(Number(m[1]));
  rest=rest.slice(0,m.index);
 }
 return {family:rest,gens};
}
function laterGeneration(a:number[],b:number[]){
 for(let i=0;i<Math.max(a.length,b.length);i++){
  if((a[i]??0)!==(b[i]??0))return (a[i]??0)>(b[i]??0);
 }
 return false;
}
// Names of the session folders a newer generation (or the busy conversation a fork branched off) has replaced.
function supersededSessions(names:string[]){
 const newest=new Map<string,number[]>();
 for(const n of names){
  if(n.includes('~'))continue;
  const {family,gens}=generationOf(n);
  const cur=newest.get(family);
  if(!cur||laterGeneration(gens,cur))newest.set(family,gens);
 }
 return new Set(names.filter(n=>{
  if(n.includes('~'))return true;
  const {family,gens}=generationOf(n);
  return laterGeneration(newest.get(family)||[],gens);
 }));
}
// Low priority for the deletes; ionice is Linux's (util-linux), elsewhere nice alone.
const LOW_IO=existsSync('/usr/bin/ionice')?['-n','15','ionice','-c3']:['-n','15'];
const LIVE_STATUSES="('queued','running','scheduled','awaiting_approval','paused')";
const SESSION_LAST_SQL=`SELECT MAX(updated) last, SUM(status IN ${LIVE_STATUSES}) live FROM tasks WHERE space_id=? AND (session_key=? OR session_key LIKE ?)`;
function sessionScratch(dir:string):string[]{
 const keep=new Set(sessionMemory(dir,'.').map(p=>p.slice(2)));
 return readdirSync(dir).filter(n=>!keep.has(n)).map(n=>join(dir,n));
}
function folderTime(dir:string){
 let t=statSync(dir).mtimeMs;
 for(const n of readdirSync(dir)){try{t=Math.max(t,statSync(join(dir,n)).mtimeMs);}catch{}}
 return t;
}
export async function sweepSessionScratch(){
 const cutoff=Date.now()-SESSION_IDLE_DAYS*864e5;
 const supersededCutoff=Date.now()-SUPERSEDED_IDLE_DAYS*864e5;
 const before=freeBytes().free;
 let cleaned=0;
 for(const space of readdirSync(join(root,'spaces'),{withFileTypes:true})){
  const sessions=join(root,'spaces',space.name,'sessions');
  if(!space.isDirectory()||!existsSync(sessions))continue;
  const folders=readdirSync(sessions,{withFileTypes:true}).filter(s=>s.isDirectory());
  const superseded=supersededSessions(folders.map(s=>s.name));
  for(const s of folders){
   const dir=join(sessions,s.name);
   const row:any=db.prepare(SESSION_LAST_SQL).get(space.name,s.name,s.name+'~%');
   if(row?.live)continue;
   // Codex unpacked temp files are never needed across runs, regardless of session age.
   const codexTmp=join(dir,'codex','.tmp');
   if(existsSync(codexTmp)){try{rmSync(codexTmp,{recursive:true,force:true});}catch{}}
   const last=row?.last?Date.parse(row.last):folderTime(dir);
   if(last>(superseded.has(s.name)?supersededCutoff:cutoff))continue;
   const scratch=sessionScratch(dir);
   if(!scratch.length)continue;
   await exec('nice',[...LOW_IO,'rm','-rf','--',...scratch],{maxBuffer:1024*1024});
   cleaned++;
  }
 }
 if(cleaned)event('system',`已清理 ${cleaned} 个闲置会话（旧代 ${SUPERSEDED_IDLE_DAYS} 天、其余 ${SESSION_IDLE_DAYS} 天）里的临时文件（会话记忆保留），腾出约 ${((freeBytes().free-before)/1e9).toFixed(1)} GB`);
 return cleaned;
}

function newestMtime(p:string):number{
 try{
  const st=statSync(p);
  let t=st.mtimeMs;
  if(st.isDirectory()){
   for(const n of readdirSync(p)){t=Math.max(t,newestMtime(join(p,n)));}
  }
  return t;
 }catch{return Date.now();}
}
/** Remove friend workspace inbox/ entries older than maxAgeDays (never touches uploads/ or out/). */
export async function sweepGuestInbox(maxAgeDays=14){
 const base=join(root,'spaces','guest','workspace');
 if(!existsSync(base))return 0;
 const cutoff=Date.now()-maxAgeDays*864e5;
 const before=freeBytes().free;
 let removed=0;
 for(const user of readdirSync(base,{withFileTypes:true})){
  if(!user.isDirectory())continue;
  const inbox=join(base,user.name,'inbox');
  if(!existsSync(inbox))continue;
  for(const entry of readdirSync(inbox,{withFileTypes:true})){
   const full=join(inbox,entry.name);
   if(newestMtime(full)>=cutoff)continue;
   try{rmSync(full,{recursive:true,force:true});removed++;}catch{}
  }
 }
 if(removed)event('system',`已清理 ${removed} 个超过 ${maxAgeDays} 天的访客 inbox 临时文件，腾出约 ${Math.max(0,(freeBytes().free-before)/1e9).toFixed(2)} GB`);
 return removed;
}

/** Remove idle deterministic Antigravity HOME directories older than maxAgeDays (never active tasks). */
export async function sweepAgyHomes(maxAgeDays=14){
 const base=join(root,'control','agy-homes');
 if(!existsSync(base))return 0;
 const cutoff=Date.now()-maxAgeDays*864e5;
 const activeKeys=new Set([...running.values()].map((p:any)=>String(p.sessionKey||p.taskId||'').replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,32)).filter(Boolean));
 let removed=0;
 for(const entry of readdirSync(base,{withFileTypes:true})){
  if(!entry.isDirectory())continue;
  if([...activeKeys].some(k=>entry.name.includes(`-${k}-`)))continue;
  const full=join(base,entry.name);
  if(newestMtime(full)>=cutoff)continue;
  try{rmSync(full,{recursive:true,force:true});removed++;}catch{}
 }
 if(removed)event('system',`已清理 ${removed} 个超过 ${maxAgeDays} 天的 Antigravity 会话缓存目录`);
 return removed;
}

// A shared package cache (dep-cache.ts) past this size is emptied at night, when no task of its pool runs; the next
// tasks fill it again with what is actually used.
const DEP_CACHE_MAX_BYTES=25e9;
async function trimDepCaches(){
 for(const pool of cachePools()){
  if([...running.values()].some((p:any)=>cachePool(p.space)===pool))continue;
  const dir=cacheDir(pool);
  const {stdout}=await exec('du',['-sb',dir],{maxBuffer:1024*1024});
  const bytes=Number(String(stdout).split(/\s/)[0])||0;
  if(bytes<=DEP_CACHE_MAX_BYTES)continue;
  // Go keeps its module cache read-only; make it writable so it can go.
  await exec('chmod',['-R','u+w',dir],{maxBuffer:1024*1024}).catch(()=>{});
  const entries=readdirSync(dir).map(n=>join(dir,n));
  if(entries.length)await exec('nice',[...LOW_IO,'rm','-rf','--',...entries],{maxBuffer:1024*1024});
  event('system',`共享依赖缓存（${pool}）超过 ${DEP_CACHE_MAX_BYTES/1e9} GB（${(bytes/1e9).toFixed(1)} GB），已清空，之后的任务按需重建`);
 }
}

// The archive's entries: `spaces` is opened up so that sessions contribute only their memory; the rest as given.
function archiveEntries(paths:string[]):string[]{
 const out:string[]=[];
 for(const path of paths){
  if(path!=='spaces'){out.push(path);continue;}
  for(const space of readdirSync(join(root,'spaces'),{withFileTypes:true})){
   if(!space.isDirectory())continue;
   for(const e of readdirSync(join(root,'spaces',space.name),{withFileTypes:true})){
    const rel=`spaces/${space.name}/${e.name}`;
    if(e.name!=='sessions'||!e.isDirectory()){out.push(rel);continue;}
    for(const s of readdirSync(join(root,rel),{withFileTypes:true})){
     if(s.isDirectory())out.push(...sessionMemory(join(root,rel,s.name),`${rel}/${s.name}`));
    }
   }
  }
 }
 return out;
}
const freeBytes=()=>{const s=statfsSync(root);return {free:s.bavail*s.bsize,total:s.blocks*s.bsize};};

// Database copies are kept for two weeks; file archives only for the latest KEEP_ARCHIVES (pruned before the new one is written).
function pruneSnapshots(dir:string,name:string){
 const files=readdirSync(dir).filter(f=>f.endsWith('.sqlite')).sort().reverse();
 for(const f of files.slice(KEEP_DB_COPIES)){
  unlinkSync(join(dir,f));
  const archive=join(dir,f.replace(/\.sqlite$/,'.tar.gz'));
  if(existsSync(archive))unlinkSync(archive);
 }
 for(const f of readdirSync(dir).filter(f=>f.endsWith('.tar.gz.partial')))unlinkSync(join(dir,f));
 // Today's own name never counts as a kept archive: a run cut short by a restart may have left it half-written
 // (pruning would then keep it and delete the good archives). Keep at least the latest good one during write/check.
 const archives=readdirSync(dir).filter(f=>f.endsWith('.tar.gz')&&f!==name+'.tar.gz').sort().reverse();
 for(const f of archives.slice(Math.max(1,KEEP_ARCHIVES-1)))unlinkSync(join(dir,f));
 return archives;
}

export async function snapshot(label=now().replace(/[:.]/g,'-')){
 const dir=join(root,'snapshots');
 const {backup}=await import('node:sqlite');
 // Keep a previous completed pair intact if retrying its label after an interrupted service restart.
 let name='herald-'+label;
 if(existsSync(join(dir,name+'.tar.gz')))name+='-'+now().replace(/[:.]/g,'-');
 const file=join(dir,name+'.sqlite');
 const verifyLibrary=verifyLibraryBackup();
 await backup(db,file);
 const archives=pruneSnapshots(dir,name);
 const last=archives[0]?statSync(join(dir,archives[0])).size:0;
 const {free,total}=freeBytes();
 const need=last*1.3+Math.max(10e9,total*0.05);
 if(free<need){
  const msg=`空间资料归档已跳过：磁盘剩余 ${(free/1e9).toFixed(0)} GB，不够写一份约 ${(last/1e9).toFixed(0)} GB 的归档并留出余量（数据库快照已完成）`;
  event('error',msg);
  return {ok:false,error:msg};
 }
 const out=join(dir,name+'.tar.gz'),tmp=out+'.partial',list=out+'.list';
 // pigz -p 2 keeps the .tar.gz format but finishes in a fraction of gzip's single-core half hour; nice/ionice keep the
 // service and tasks responsive meanwhile (otherwise it loads CPU and disk for a long stretch every night).
 try{
  const excludes=[...ARCHIVE_EXCLUDES.map(x=>'--exclude=spaces/*/'+x),'--exclude=spaces/*/sessions/*/codex/.tmp',...GUEST_ARCHIVE_EXCLUDES];
  writeFileSync(list,archiveEntries(backupFiles(root,dataDirs())).join('\0'),{mode:0o600});
  await exec('nice',['-n','15','ionice','-c3','tar','--use-compress-program=pigz -p 2','-cf',tmp,...excludes,'-C',root,'--null','-T',list],{maxBuffer:1024*1024});
  verifyLibrary();
  chmodSync(tmp,0o600);
  renameSync(tmp,out);
  for(const f of readdirSync(dir).filter(f=>f.endsWith('.tar.gz')).sort().reverse().slice(KEEP_ARCHIVES))unlinkSync(join(dir,f));
 }
 catch(e){if(existsSync(tmp))unlinkSync(tmp);throw e;}
 finally{if(existsSync(list))unlinkSync(list);}
 event('backup','空间资料与控制数据库一致性快照已完成');
 return {ok:true};
}

// Tell the owner (once a day) before the disk fills: a full disk stops every write, so nothing else would report it.
// Watch rules: states that should not last, each told to the owner once per task (setting watchTold), never acted on
// beyond a nudge. A reply that never reached its asker is told at the moment it fails (connectors.ts).
const QUIET_RUN_MS=3*3600e3,LATE_WAKE_MS=10*60e3,LATE_WAKE_TELL_MS=30*60e3;
const iso=(ms:number)=>new Date(Date.now()-ms).toISOString();
function watchRules(){
 const told:Record<string,string>=getSetting('watchTold',{})||{};
 const tell=(key:string,msg:string,taskId:string)=>{if(told[key])return;told[key]=now();event('watch',msg,null,taskId);queuePrivateBrief('👀 '+msg);};
 // Running with no sign of life (no event, no tool call, no update) for hours: the executor may hang without exiting.
 for(const t of db.prepare(`SELECT t.id,t.title,t.space_id FROM tasks t WHERE t.status='running' AND t.updated<?
  AND NOT EXISTS(SELECT 1 FROM events e WHERE e.task_id=t.id AND e.created>=?) AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.task_id=t.id AND o.created>=?)
  AND NOT EXISTS(SELECT 1 FROM questions q WHERE q.task_id=t.id AND q.answer IS NULL)`).all(iso(QUIET_RUN_MS),iso(QUIET_RUN_MS),iso(QUIET_RUN_MS)) as any[])
  tell('quiet:'+t.id,`任务「${String(t.title).slice(0,60)}」（${t.id.slice(0,8)}，${t.space_id}）运行中但 3 小时没有任何动静，可能卡住了，请看一下（没有自动停止它）。`,t.id);
 // A wake that is late: the timer is poked once; still late later on, the owner hears of it.
 for(const t of db.prepare("SELECT id,title,space_id,next_wake FROM tasks WHERE status='scheduled' AND next_wake<?").all(iso(LATE_WAKE_MS)) as any[]){
  if(!told['late:'+t.id]){told['late:'+t.id]=now();event('watch',`唤醒迟了（应在 ${t.next_wake}），重新触发调度`,t.space_id,t.id);kick();continue;}
  if(t.next_wake<iso(LATE_WAKE_TELL_MS))tell('late2:'+t.id,`任务「${String(t.title).slice(0,60)}」（${t.id.slice(0,8)}）该在 ${localTime(new Date(t.next_wake),16)} 唤醒，到现在还没跑，请看一下。`,t.id);
 }
 // Keys of tasks no longer in those states are dropped after a day, so the setting stays small.
 const day=iso(86400e3);for(const k of Object.keys(told))if(told[k]<day)delete told[k];
 setSetting('watchTold',told);
}
function diskWatch(){
 try{
  const {free,total}=freeBytes();
  if(free>=Math.max(15e9,total*0.08))return;
  const day=localTime(new Date(),10);
  if(getSetting('diskAlert')===day)return;
  setSetting('diskAlert',day);
  const msg=`服务器磁盘只剩 ${(free/1e9).toFixed(1)} GB（共 ${(total/1e9).toFixed(0)} GB）。写满后 ${AGENT} 的所有任务都会失败，请尽快清理。`;
  event('error',msg);
  queuePrivateBrief(msg);
 }
 catch(e:any){console.error('[diskWatch]',String(e?.message||e).slice(0,200));}
}

