// Measure launch contention across control processes without starting containers.
// Up to sixteen OS processes share an isolated local file. Each client owns an
// independent connection, FIFO position and lease, even in larger samples.
import {fork} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {startPool} from '../core/tasks/start-pool.ts';

const clients=Number(process.argv[2]??10),slots=Number(process.argv[3]??2);
const launches=Number(process.argv[4]??clients);
if(!Number.isInteger(clients)||clients<1||clients>300||!Number.isInteger(slots)||slots<1||
   !Number.isInteger(launches)||launches<clients||launches>3000)
 throw Error('Usage: node tests/start-pool.bench.mjs [clients 1-300] [slots] [launches clients-3000]');
const file=process.argv[5];
if(process.send && file){
 const run=async(_,i)=>{
  const pool=startPool({file,slots});
  try{
   const spans=[];
   for(let j=i;j<launches;j+=clients){
    let lease;
    while(!(lease=pool.acquire()))await wait(pool.retryMs+Math.random()*25);
    const start=performance.timeOrigin+performance.now();
    await wait(50);
    const end=performance.timeOrigin+performance.now();
    if(!lease.valid())throw Error('Expired reservation');
    lease.release();
    spans.push({start,end});
   }
   return spans;
  }finally{pool.close();}
 };
 process.once('message',async()=>process.send((await Promise.all(Array.from({length:clients},run))).flat()));
 process.send('ready');
}else{
 const dir=mkdtempSync(join(tmpdir(),'pool-bench-'));
 const children=[];
 const workers=Math.min(launches>clients?16:10,clients);
 try{
  let ready=0,epoch;
  const samples=await Promise.all(Array.from({length:workers},(_,i)=>new Promise((resolve,reject)=>{
   const count=Math.ceil((clients-i)/workers);
   const child=fork(import.meta.filename,[String(count),String(slots),String(Math.ceil((launches-i)/workers)),join(dir,'slots.db')],{env:{},execArgv:[]});
   children.push(child);
   child.on('error',reject);
   child.on('exit',()=>reject(Error('Worker exited before reporting')));
   child.on('message',message=>{
    if(message!=='ready')return resolve(message);
    if(++ready===workers){
     epoch=performance.timeOrigin+performance.now();
     for(const worker of children)worker.send('start');
    }
   });
  })));
  const rows=samples.flat().sort((a,b)=>a.start-b.start);
  const events=rows.flatMap(r=>[[r.start,1],[r.end,-1]]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  let active=0,peak=0;
  for(const [,delta] of events){active+=delta;peak=Math.max(peak,active);}
  if(peak>slots||rows.length!==launches)throw Error('Launch bound violated');
  console.log(JSON.stringify({workers,clients,launches,slots,peak,p95WaitMs:Math.round(rows[Math.ceil(launches*.95)-1].start-epoch),
   durationMs:Math.round(events.at(-1)[0]-epoch)}));
 }finally{
  for(const child of children)if(child.connected)child.disconnect();
  rmSync(dir,{recursive:true,force:true});
 }
}
