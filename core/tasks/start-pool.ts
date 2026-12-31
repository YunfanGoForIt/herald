// Local, trusted control processes share launch slots. The database holds no task,
// account or instance data. A transaction is never held while starting a worker.
import {randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const WAIT_MS=5000, LEASE_MS=30000;
export type StartLease={valid:()=>boolean;release:()=>void};

export function startPool(config:{file:string;slots:number}) {
 if(!config || typeof config.file!=='string' || !isAbsolute(config.file) ||
    !Number.isSafeInteger(config.slots) || config.slots<1)throw Error('Invalid scheduler.startPool');
 const {file,slots}=config;
 const owner=randomUUID();
 let db:DatabaseSync|undefined;
 let waiting:string|undefined;
 let retryMs=0;

 function open(){
  if(db)return db;
  const sql=new DatabaseSync(file,{timeout:10});
  try{
   sql.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS start_tickets(
     seq INTEGER PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, owner TEXT NOT NULL,
     slots INTEGER NOT NULL, active INTEGER NOT NULL, deadline INTEGER NOT NULL)`);
  }catch(e){sql.close();throw e;}
  db=sql;
  return db;
 }

 function remove(ticket:string,until:number){
  try{db?.prepare('DELETE FROM start_tickets WHERE ticket=?').run(ticket);}
  catch{
   // A busy writer can outlast the short host-side timeout. Expiry is the final fallback.
   if(Date.now()<until)setTimeout(()=>remove(ticket,until),250).unref();
  }
 }

 function lease(ticket:string,deadline:number):StartLease {
  let done=false;
  const issuedBy=db!;
  const valid=()=>!done && db===issuedBy && Date.now()<deadline;
  const pulse=setInterval(()=>{
   if(!valid()){clearInterval(pulse);return;}
   const next=Date.now()+LEASE_MS;
   try{
    if(issuedBy.prepare('UPDATE start_tickets SET deadline=? WHERE ticket=? AND deadline>?')
      .run(next,ticket,Date.now()).changes)deadline=next;
    else done=true;
   }catch{/* Keep the previous deadline until the next renewal. */}
  },LEASE_MS/4).unref();
  return {valid,release(){
   clearInterval(pulse);
   if(!done)remove(ticket,deadline);
   done=true;
  }};
 }

 function acquire():StartLease|null {
  // One FIFO waiter per process. Active leases and earlier waiters reserve
  // capacity, so a fast poller cannot skip a process waiting for its turn.
  const ticket=waiting??=randomUUID();
  retryMs=150;
  try{
   const sql=open();
   sql.exec('BEGIN IMMEDIATE');
   const now=Date.now();
   sql.prepare('DELETE FROM start_tickets WHERE deadline<=?').run(now);
   if(sql.prepare('SELECT 1 FROM start_tickets WHERE slots<>? LIMIT 1').get(slots))
    throw Error('Conflicting scheduler.startPool.slots');
   sql.prepare(`INSERT INTO start_tickets(ticket,owner,slots,active,deadline) VALUES(?,?,?,0,?)
    ON CONFLICT(ticket) DO UPDATE SET deadline=excluded.deadline WHERE deadline<?`)
    .run(ticket,owner,slots,now+WAIT_MS,now+WAIT_MS/2);
   const ahead=Number(sql.prepare(`SELECT COUNT(*) n FROM start_tickets WHERE active=1
    OR seq<(SELECT seq FROM start_tickets WHERE ticket=?)`).get(ticket)!.n);
   if(ahead>=slots){
    sql.exec('COMMIT');
    // Poll near the front more often, while later positions back off by waves of launches.
    retryMs=Math.min(1000,40+50*Math.floor((ahead-slots)/slots));
    return null;
   }
   sql.prepare('UPDATE start_tickets SET active=1,deadline=? WHERE ticket=?').run(now+LEASE_MS,ticket);
   sql.exec('COMMIT');
   waiting=undefined;
   retryMs=0;
   return lease(ticket,now+LEASE_MS);
  }catch(e:any){
   if(db?.isTransaction)db.exec('ROLLBACK');
   if([5,6].includes(e?.errcode&255))return null; // SQLite busy or locked
   throw e;
  }
 }
 function withdraw(){
  if(waiting)remove(waiting,Date.now()+WAIT_MS);
  waiting=undefined;
  retryMs=0;
 }
 function close(){
  try{db?.prepare('DELETE FROM start_tickets WHERE owner=?').run(owner);}
  catch{/* An interrupted process leaves only expiring tickets. */}
  db?.close();
  db=undefined;
  waiting=undefined;
  retryMs=0;
 }
 return {acquire,withdraw,close,get retryMs(){return retryMs;}};
}
