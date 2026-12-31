// Delivery language follows the recipient even when the worker uses another locale.
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const dir=mkdtempSync(join(tmpdir(),'execution-locale-'));
process.env.HERALD_DATA=join(dir,'data');
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_PROFILE=JSON.stringify({agent:{name:'Helper'},owner:{name:'Owner'},defaultLocale:'zh-CN',harnesses:['pi'],extensions:[]});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,now,setSetting,saveCredential,setUserMeta,event}=await import('../core/store.ts');
const {withLocale}=await import('../core/i18n/server.ts');
const {addChannel}=await import('../core/channel.ts');
const {announceQuestion,announceRequest,sweepRequests}=await import('../core/broker/inbox.ts');
const {listSecrets}=await import('../core/broker/secrets.ts');
const {SETTINGS}=await import('../core/broker/desk-settings.ts');
const {loadHarnesses,harnessView}=await import('../core/harness.ts');
const {dailyBrief}=await import('../core/tasks/upkeep.ts');
const {retryRecurring}=await import('../core/tasks/runs.ts');

after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
for(const id of ['owner','member']){
 db.prepare('INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES(?,?,?,?,?)').run(id,id,id,now(),now());
}
addChannel({id:'local',label:'Local',appName:'Local',config:{save:'bot'}});
setSetting('supervisor',{spaceId:'private',kind:'local',appId:'app'});
saveCredential('private','local',{enabled:true,appId:'app',ownerId:'lead',privateChatId:'owner-room'});
const origin=JSON.stringify({platform:'local',configSpace:'private',appId:'app',senderId:'sender',
 chatId:'member-room',isPrivate:true,teamUserId:'member'});
const insert=(id,status)=>db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
 VALUES(?,'private','Report','Body',?,'work',?,?,?)`).run(id,status,origin,now(),now());
const last=()=>db.prepare('SELECT body,rich,origin FROM outbox ORDER BY rowid DESC LIMIT 1').get();

test('approvals, private requests and daily summaries honor separate owner and member languages',()=>{
 setUserMeta('owner','language',{locale:'en'});
 setUserMeta('member','language',{locale:'zh-CN'});
 insert('request01','awaiting_approval');
 const row=db.prepare("SELECT * FROM tasks WHERE id='request01'").get();
 withLocale('zh-CN',()=>{
  announceRequest(row.id,'Member','Lab','请确认 {title}');
  assert.match(last().body,/Reply “approve” or “reject”/);
  assert.ok(last().body.includes('请确认 {title}'));
  event('question','任务有问题等待你回答','private',row.id);
  assert.match(last().body,/waiting for your answer/);
  assert.doesNotMatch(last().body,/\p{Script=Han}/u);
  announceQuestion(row,'question1','Reply?');
  assert.match(last().body,/Reply directly|Reply to this message/);
  dailyBrief(now().slice(0,10));
  assert.match(last().body,/Daily briefing|daily briefing/);
  const rich=JSON.parse(last().rich);
  assert.equal(rich.fields[2].label,'Awaiting approval');
  assert.doesNotMatch(last().rich,/\p{Script=Han}/u);
 });
 db.prepare("UPDATE outbox SET created=? WHERE kind='approval'").run(new Date(Date.now()-3*86400e3).toISOString());
 withLocale('en',()=>sweepRequests());
 assert.equal(JSON.parse(last().origin).chatId,'member-room');
 assert.match(last().body,/已关闭/);
 setUserMeta('owner','language',{locale:'zh-CN'});
 withLocale('en',()=>announceQuestion(row,'question2','问题'));
 assert.match(last().body,/直接回复/);
});

test('the retry limit survives a locale change',()=>{
 insert('recurring','running');
 const t={id:'recurring',space_id:'private',origin,prompt:'【唤醒】'};
 for(const locale of ['en','zh-CN','en']){
  setUserMeta('member','language',{locale});
  assert.equal(retryRecurring(t,'fixture'),true);
  const msg=db.prepare("SELECT message FROM events WHERE task_id='recurring' ORDER BY id DESC LIMIT 1").get().message;
  assert.match(msg,locale==='en'?/Retrying in one hour/:/1 小时后重试/);
 }
 setUserMeta('member','language',{locale:'zh-CN'});
 assert.equal(retryRecurring(t,'fixture'),false);
});

test('loaded harness metadata, tools and credential fields remain request scoped',async()=>{
 await loadHarnesses();
 saveCredential('private','secret:sample',{value:'fixture'});
 const lookup=locale=>withLocale(locale,async()=>{
  await Promise.resolve();
  const pi=harnessView().find(h=>h.id==='pi');
  return [pi.description,pi.reason,pi.connection.fields[0].label,SETTINGS['collab.workEffort'].desc,listSecrets()[0].fields[0].label];
 });
 const [en,zh]=await Promise.all([lookup('en'),lookup('zh-CN')]);
 for(const text of en)assert.doesNotMatch(text,/\p{Script=Han}/u);
 for(const text of zh)assert.match(text,/\p{Script=Han}/u);
 assert.equal(en.at(-1),'Secret key');
});

test('standalone harness instructions use the current turn language',async()=>{
 for(const id of ['pi','opencode','claude-code','codex','acp','antigravity']){
  const {notes}=await import('../harnesses/'+id+'/notes.mjs');
  assert.doesNotMatch(notes({locale:'en'},{AGENT:'Helper'}),/\p{Script=Han}/u);
  assert.match(notes({locale:'zh-CN'},{AGENT:'Helper'}),/\p{Script=Han}/u);
 }
});
