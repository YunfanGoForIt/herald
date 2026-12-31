// Measure launch contention across control processes without starting containers.
// Up to ten OS processes share an isolated local file. Each client owns an
// independent connection, FIFO position and lease, even in larger samples.
import {fork} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {startPool} from '../core/tasks/start-pool.ts';

const clients=Number(process.argv[2]??10),slots=Number(process.argv[3]??2);
if(!Number.isInteger(clients)||clients<1||clients>300||!Number.isInteger(slots)||slots<1)
 throw Error('Usage: node tests/start-pool.bench.mjs [clients 1-300] [slots]');
const file=process.argv[4];
if(process.send && file){
 const run=async()=>{
  const pool=startPool({file,slots});
  try{
   let lease;
   while(!(lease=pool.acquire()))await wait(pool.retryMs+Math.random()*25);
   const start=Date.now();
   await wait(50);
   const end=Date.now();
   lease.release();
   return {start,end};
  }finally{pool.close();}
 };
 process.once('message',async()=>process.send(await Promise.all(Array.from({length:clients},run))));
 process.send('ready');
}else{
 const dir=mkdtempSync(join(tmpdir(),'pool-bench-'));
 const children=[];
 const workers=Math.min(10,clients);
 try{
  let ready=0,epoch;
  const samples=await Promise.all(Array.from({length:workers},(_,i)=>new Promise((resolve,reject)=>{
   const count=Math.ceil((clients-i)/workers);
   const child=fork(import.meta.filename,[String(count),String(slots),join(dir,'slots.db')],{env:{},execArgv:[]});
   children.push(child);
   child.on('error',reject);
   child.on('exit',()=>reject(Error('Worker exited before reporting')));
   child.on('message',message=>{
    if(message!=='ready')return resolve(message);
    if(++ready===workers){
     epoch=Date.now();
     for(const worker of children)worker.send('start');
    }
   });
  })));
  const rows=samples.flat().sort((a,b)=>a.start-b.start);
  const events=rows.flatMap(r=>[[r.start,1],[r.end,-1]]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  let active=0,peak=0;
  for(const [,delta] of events){active+=delta;peak=Math.max(peak,active);}
  if(peak>slots||rows.length!==clients)throw Error('Launch bound violated');
  console.log(JSON.stringify({workers,clients,slots,peak,p95WaitMs:rows[Math.ceil(clients*.95)-1].start-epoch,
   durationMs:events.at(-1)[0]-epoch}));
 }finally{
  for(const child of children)if(child.connected)child.disconnect();
  rmSync(dir,{recursive:true,force:true});
 }
}
