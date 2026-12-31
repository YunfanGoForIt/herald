// Compare equivalent maintenance queries on a cold history and a mostly deferred outbox.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'maintenance-bench-'));
process.env.HERALD_DATA=root;
process.env.HERALD_KEY=join(root,'key');
process.env.HERALD_PROFILE='{"extensions":[]}';
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
try {
 const {db}=await import('../core/store.ts');
 const {sessionsInWindow}=await import('../core/tasks/distill.ts');
 const {deliverOutbox}=await import('../core/conversation/connectors.ts');
 const insert=db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,session_key,executor,created,updated)
  VALUES(?,'private','Task','Prompt','complete','qa','{}',?,'worker',?,?)`);
 const queue=db.prepare("INSERT INTO outbox(id,origin,body,created,not_before) VALUES(?,'{}','queued',?,?)");
 const now=new Date().toISOString(),ago=new Date(Date.now()-60000).toISOString();
 const later=new Date(Date.now()+3600000).toISOString();
 const tasks=25000,pending=5000;
 db.exec('BEGIN');
 for(let i=0;i<tasks;i++)insert.run('task-'+i,'session-'+Math.floor(i/5),ago,ago);
 for(let i=0;i<pending;i++)queue.run('msg-'+i,now,later);
 db.exec('COMMIT');
 const allSessions=()=>db.prepare(`SELECT session_key key,space_id space,MAX(updated) last FROM tasks
  WHERE session_key IS NOT NULL AND executor!='' AND mode!='distill'
  GROUP BY session_key HAVING last BETWEEN ? AND ?`).all(now,later);
 const window=()=>sessionsInWindow(now,later);
 const allDeferred=()=>db.prepare(`SELECT * FROM outbox WHERE status='pending' AND (not_before IS NULL OR not_before<=?)
  AND (retry_at IS NULL OR retry_at<=?) ORDER BY coalesce(not_before,created) LIMIT 10`).all(now,now);
 assert.deepEqual(allSessions(),window());
 assert.deepEqual(allDeferred(),[]);
 const median=async fn=>{
  const samples=[];
  for(let i=0;i<25;i++){
   const started=performance.now();
   await fn();
   samples.push(performance.now()-started);
  }
  return Number(samples.sort((a,b)=>a-b)[12].toFixed(4));
 };
 console.log(JSON.stringify({tasks,pending,historyMs:await median(allSessions),windowMs:await median(window),
  deferredScanMs:await median(allDeferred),deadlineCheckMs:await median(deliverOutbox)}));
 db.close();
} finally { rmSync(root,{force:true,recursive:true}); }
