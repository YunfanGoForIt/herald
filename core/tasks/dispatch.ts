import {t as tr} from '../i18n/server.ts';
// The in-process scheduler: kick() asks for a pass, dispatchPass()/pickNext() choose what may start now, armWake()
// sets the timer for the next scheduled wake. Part of the scheduler facade (scheduler.ts).
import {profile} from '../profile.mjs';
import {collabSettings, db, event, now} from '../store.ts';
import {inProcessMayStart} from './longwake.ts';
import {randomBytes} from 'node:crypto';
import {maintenance, running} from './lifecycle.ts';
import {startTask} from './start.ts';
import {startPool} from './start-pool.ts';
// ---------- scheduler ----------
// One in-process scheduler for all scenes. kick() runs a pass soon (calls coalesce); after each pass a timer is set for
// the next scheduled wake, never more than a minute away. A pass starts every task it may start right now: live
// messages first (oldest first, across scenes), a busy conversation's new message in a fork of it, and background
// knowledge work in at most one slot while one stays free for live messages. Starting is not awaited in the pass:
// each start holds a placeholder in `running`, so capacity and busy conversations are counted from the first moment.
let passPending=false,passRunning=false,passAgain=false,wakeTimer:NodeJS.Timeout|null=null;
export const cooldown=new Map<string,number>();
export function kick(){
 if(passPending)return;
 passPending=true;
 setImmediate(()=>{passPending=false;void dispatchPass();});
}
// Someone is waiting for this answer right now: a person's message in a chat (not overheard, not from a bot), a CLI
// request or a dashboard task. Scheduled wakes, knowledge work and bot messages are not interactive.
export function interactive(x:any){
 if(x.mode==='distill'||x.status!=='queued')return false;
 let o:any={};
 try{o=JSON.parse(x.origin||'{}');}catch{}
 return !o.implicit&&(!!o.cli||o.platform==='dashboard'||o.platform==='web'||(!!o.chatId&&o.senderType!=='app'));
}
// Avoid materializing prompt, result and attachment columns for the entire backlog.
// Merge the already ordered queue with only the scheduled rows that are due.
// An OR query would spool every queued origin into a temporary sort before
// yielding even one row. The rowid tie-breaker is common to both streams.
const candidates=db.prepare(`SELECT created,rowid,id,mode,status,session_key,attempts,updated,next_wake,origin,space_id
 FROM tasks INDEXED BY tasks_queued_created WHERE status='queued'
 UNION ALL
 SELECT created,rowid,id,mode,status,session_key,attempts,updated,next_wake,NULL,space_id
 FROM tasks WHERE status='scheduled' AND next_wake<=?
 ORDER BY created,rowid`);
const byId=db.prepare('SELECT * FROM tasks WHERE id=?');

function candidate(skip:Set<string>){
 const max=collabSettings().maxParallel;
 if(running.size>max)return null;
 const reserveOnly=running.size>=max;
 const busyKeys=new Set<string>();
 let background=false;
 for(const worker of running.values()){
  busyKeys.add(worker.sessionKey);
  if(worker.background)background=true;
 }
 const at=Date.now();
 for(const [id,until] of cooldown)if(until<=at)cooldown.delete(id);
 let fork:string|undefined,distill:string|undefined,selected:string|undefined;
 for(const x of candidates.iterate(now()) as Iterable<any>){
  if(running.has(x.id)||skip.has(x.id)||cooldown.has(x.id))continue;
  if(reserveOnly&&!interactive(x))continue;
  if(x.status==='scheduled'&&!inProcessMayStart(x))continue;
  const free=!busyKeys.has(x.session_key||x.id);
  if(x.mode==='distill'){
   if(free&&!background&&running.size<max-1)distill??=x.id;
  }else if(free){
   selected=x.id;
   break;
  }else if(!fork&&x.status==='queued'&&x.session_key&&!x.attempts){
   let o;
   try{o=JSON.parse(x.origin||'{}');}catch{continue;}
   if(o?.chatId||o?.webThread)fork=x.id;
  }
 }
 const id=selected||fork||distill;
 return id?{id,fork:id===fork}:null;
}
function claim({id,fork}:{id:string;fork:boolean}){
 const task:any=byId.get(id);
 if(task&&fork){
  task.session_key+=`~p${randomBytes(3).toString('hex')}`;
  db.prepare('UPDATE tasks SET session_key=? WHERE id=?').run(task.session_key,id);
 }
 return task||null;
}

export function pickNext(skip:Set<string>){
 const next=candidate(skip);
 return next?claim(next):null;
}

const limits=profile.scheduler||{};
function limit(name:string, fallback:number) {
 const value=limits[name]??fallback;
 if(!Number.isSafeInteger(value)||value<0)throw Error('Invalid scheduler.'+name);
 return value;
}
const reserveMiB=limit('minFreeMiB',0);
const maxStarting=limit('maxStarting',0);
const pool=limits.startPool===undefined?undefined:startPool(limits.startPool);
if(pool)process.once('exit',pool.close);
let poolError=false;
export function dispatchPoolStatus(){
 return !pool?'disabled':poolError?'unavailable':pool.retryMs?'waiting':'ready';
}
let pressure=false;
export function dispatchPaused() { return pressure; }
export async function dispatchPass(){
 if(passRunning){passAgain=true;return;}
 passRunning=true;
 let waiting=false,retryPool=false;
 try{
  const tried=new Set<string>();
  pressure=false;
  while(!maintenance){
   // Wait before mutating any queue row, including a busy session's fork.
   if(maxStarting && [...running.values()].filter(p=>p.starting).length>=maxStarting)break;
   if(reserveMiB && process.availableMemory()<reserveMiB*1024**2){
    pressure=true;
    break;
   }
   const next=candidate(tried);
   if(!next)break;
   let lease;
   if(pool){
    try{lease=pool.acquire();poolError=false;}
    catch{
     if(!poolError)event('error',tr('Launch pool unavailable. Check the shared file and slot count.',
      '共享启动池不可用，请检查共享文件和额度。'));
     poolError=retryPool=true;
     break;
    }
    if(!lease){waiting=true;break;}
   }
   let t;
   try{t=claim(next);}catch(e){lease?.release();throw e;}
   if(!t){lease?.release();break;}
   tried.add(t.id);
   const start=startTask(t.space_id,t,lease?.valid);
   void (lease?start.finally(lease.release):start).then(started=>{if(started && (maxStarting||pool))kick();}).catch(e=>{
    running.delete(t.id);
    cooldown.set(t.id,Date.now()+30000);
    kick();
    console.error('[startTask]',t.id,String(e?.message||e).slice(0,300));
   });
  }
 }catch(e:any){event('error',tr("Scheduling failed: ", "调度失败：")+String(e?.message||e).slice(0,200));}
 finally{
  if(!waiting)pool?.withdraw();
  passRunning=false;
  if(passAgain){passAgain=false;kick();}
  armWake(retryPool);
 }
}
export function armWake(retryPool=false){
 if(wakeTimer)clearTimeout(wakeTimer);
 const next:any=db.prepare("SELECT MIN(next_wake) at FROM tasks WHERE status='scheduled'").get();
 const delay=next?.at?Math.max(500,Math.min(60000,Date.parse(next.at)-Date.now()+250)):60000;
 const retry=pressure||retryPool?5000+Math.floor(Math.random()*1000)
  :pool?.retryMs?pool.retryMs+Math.floor(Math.random()*25):delay;
 wakeTimer=setTimeout(kick,retry);
 wakeTimer.unref();
}
