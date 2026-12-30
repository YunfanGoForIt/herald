import {instance} from '../instance.ts';
import {observe, requestId} from '../observe.ts';
import Fastify from 'fastify';
import {useSaveDoc} from '../tasks/maintenance.ts';
import {db, getSetting, setSetting, event, now, hash} from '../store.ts';
import {mountHarnessBrokerRoutes} from '../harness.ts';
import {onApprovalRequest, onApprovedAfterEnd} from '../access/approvals.ts';
import {backfillEpisodes} from '../knowledge/memory.ts';
import {deliverOutbox} from '../conversation/connectors.ts';
import {enqueue, onEnqueue, onApproved} from '../conversation/collab.ts';
import {ownerInboxFor} from './desk.ts';
import {startGuestForwards} from '../../channels/cli/guest.ts';
import net from 'node:net';
import {GUEST_GW, kick, taskCreate} from '../tasks/scheduler.ts';
import {takeNotices, receiptReminder} from '../conversation/conversation.ts';
import {scheduledMaintenance} from '../tasks/maintenance.ts';
import {mountBrokerRoutes} from '../extensions.ts';

import {lifecycleRoutes} from './routes/lifecycle.ts';
import {knowledgeRoutes} from './routes/knowledge.ts';
import {messagesRoutes} from './routes/messages.ts';
import {toolsRoutes} from './routes/tools.ts';
import {worker} from './context.ts';
import {recoverApprovalWaits} from '../tasks/operations.ts';
export {recorded} from './context.ts';
import {callStarted,callEnded} from '../tasks/liveness.ts';
// The task a broker call belongs to (its worker token), or null.
function taskOfToken(req:any):string|null{
 const h=req.headers['x-api-key']||req.headers.authorization?.replace(/^Bearer /,'');
 if(!h)return null;
 const w:any=db.prepare('SELECT task_id FROM worker_tokens WHERE token=?').get(hash(String(h)));
 return w?.task_id||null;
}
// At most one write per task every 30 s: a busy run makes many calls a minute.
const BEAT_EVERY_MS=30e3;
const LAST_BEAT_MAX=5000;
const lastBeat=new Map<string,number>();
function beat(id:string){
 const t=Date.now();
 if(t-(lastBeat.get(id)||0)<BEAT_EVERY_MS)return;
 const info=db.prepare("UPDATE tasks SET heartbeat_at=? WHERE id=? AND status='running'").run(new Date(t).toISOString(),id);
 if(!info.changes){lastBeat.delete(id);return;}
 lastBeat.delete(id);
 lastBeat.set(id,t);
 while(lastBeat.size>LAST_BEAT_MAX){
  const oldest=lastBeat.keys().next().value;
  if(oldest===undefined)break;
  lastBeat.delete(oldest);
 }
}
/** Where the broker listens: the task network's gateway (deploy/), or $HERALD_BROKER_HOST (e.g. 127.0.0.1 for local development without Docker networks). */
const BROKER_HOST=instance.brokerHost;
let relayServer:net.Server|null=null;
let relayStopped=false;
let guestForwardTimer:any=null;
let outboxTimer:any=null;
let maintenanceTimer:any=null;
function guestRelay(){
 if(relayStopped)return;
 const s=net.createServer(c=>{const up=net.connect(instance.brokerPort,BROKER_HOST);c.pipe(up);up.pipe(c);const close=()=>{c.destroy();up.destroy();};c.on('error',close);up.on('error',close);});
 relayServer=s;
 s.on('error',()=>{if(!relayStopped)setTimeout(guestRelay,60000).unref();});
 s.listen(instance.brokerPort,GUEST_GW);
}
// On shutdown the broker stops taking connections (executors retry refused ones) and lets requests already running
// finish, so a tool call in flight is not cut by a deploy.
let brokerApp:any=null;
export async function stopBroker(){
 relayStopped=true;
 if(guestForwardTimer){clearInterval(guestForwardTimer);guestForwardTimer=null;}
 if(outboxTimer){clearInterval(outboxTimer);outboxTimer=null;}
 if(maintenanceTimer){clearInterval(maintenanceTimer);maintenanceTimer=null;}
 if(relayServer){try{relayServer.close();}catch{}relayServer=null;}
 await brokerApp?.close();
}
/** Whether the broker is up (for /health). */
export const brokerListening=()=>!!brokerApp?.server?.listening;
export async function startRuntime(save:any){useSaveDoc(save);if(!getSetting('episodesBackfill',null)){try{const n=backfillEpisodes();setSetting('episodesBackfill',{at:now(),n});}catch(e:any){console.error('[memory backfill]',String(e?.message||e).slice(0,200));}}guestRelay();startGuestForwards(GUEST_GW);guestForwardTimer=setInterval(()=>startGuestForwards(GUEST_GW),300000);guestForwardTimer.unref?.();const broker=brokerApp=Fastify({logger:false,bodyLimit:8*1024*1024,genReqId:requestId});observe(broker,'broker');
 recoverApprovalWaits();
 // Liveness (core/tasks/liveness.ts): every call with a task's token is a heartbeat, and a call in flight keeps the
 // task alive however long it takes.
 broker.addHook('onRequest',async(req:any)=>{const id=taskOfToken(req);if(!id)return;req.livenessTask=id;callStarted(id);beat(id);});
 const done=async(req:any)=>{if(!req.livenessTask)return;callEnded(req.livenessTask);beat(req.livenessTask);req.livenessTask=null;};
 broker.addHook('onResponse',done);
 broker.addHook('onRequestAbort',done);
 broker.addHook('preSerialization',async(req:any,reply:any,payload:any)=>{if(!['/shell','/send','/inbox','/schedule','/guide','/knowledge/read','/usage','/tool','/recall','/company-context','/task-history','/web-search','/skills'].includes(String(req.url).split('?')[0])||!payload||typeof payload!=='object'||Array.isArray(payload)||reply.statusCode>=300)return payload;try{const w=worker(req,true);const n=[receiptReminder(w.task),takeNotices(w.task_id)].filter(Boolean).join('\n\n');if(n)return {...payload,notice:n};}catch{}return payload;});
 // Include route and task ID in internal error events for traceability.
 broker.setErrorHandler((e:any,req:any,reply)=>{reply.code(e.statusCode||500).send({error:e.statusCode?e.message:'内部操作失败'});if(!e.statusCode)event('error',`${String(req.url).split('?')[0]}：${String(e.message).slice(0,300)}`,null,req.livenessTask||null);});
 // Routes by domain (core/broker/routes/).
 lifecycleRoutes(broker);
 knowledgeRoutes(broker);
 messagesRoutes(broker);
 toolsRoutes(broker);
 mountBrokerRoutes(broker,{worker});
 // Model relays and other broker routes of the harnesses (harnesses/<id>/harness.ts).
 mountHarnessBrokerRoutes(broker,{worker});
 await broker.listen({host:BROKER_HOST,port:instance.brokerPort});
 onEnqueue(()=>void deliverOutbox().catch(()=>{}));onApproved(kick);
 onApprovalRequest((text,ref,taskId)=>{enqueue(ownerInboxFor(taskId?db.prepare('SELECT origin FROM tasks WHERE id=?').get(taskId):null),text,{kind:'opapproval',ref,taskId});});
 onApprovedAfterEnd((row,t)=>void taskCreate(t.space_id,'已批准的操作：'+t.title.slice(0,50),approvedOpPrompt(row,t),'work',JSON.parse(t.origin),true,t.session_key,row).catch(e=>event('error',`批准后的执行没能开始（${row.id}）：${String(e.message).slice(0,200)}`,t.space_id,t.id)));
 outboxTimer=setInterval(()=>{void deliverOutbox().catch(()=>{});},3000);outboxTimer.unref?.();
 maintenanceTimer=setInterval(()=>{void scheduledMaintenance().catch(e=>event('error',String(e.message).slice(0,300)));},30000);maintenanceTimer.unref?.();
}

/** The turn that performs an operation the owner approved after the task asking for it had ended. */
function approvedOpPrompt(row:any,t:any){
 return `【批准后执行】本人批准了这个对话此前申请的操作（${row.id}），申请它的那一轮已经结束：
${row.summary}

按原样执行这一个操作：同一个工具、完全相同的命令和参数（批准只认完全相同的操作，改动任何参数都要重新申请）。执行前先确认它仍然该做（对象还在、情况没变）；情况变了就不执行，说明原因。做完一两句话告诉对方结果，不做别的事。
原任务「${t.title.slice(0,80)}」。`;
}
