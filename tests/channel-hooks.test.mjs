// Drive the real connector and the SDK event dispatcher using an in-memory transport. No network or model.
import assert from 'node:assert/strict';
import {after, before, mock, test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';

const root = mkdtempSync(join(tmpdir(), 'herald-channels-'));
process.env.HERALD_DATA = join(root, 'data');
process.env.HERALD_KEY = join(root, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent: {name: 'Helper'}, mode:'team', extensions: []});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});
const {db, now, saveCredential, restartConnectors, enqueue, record, defineExtension, supportsCard, parseCardValues, redrawSent, closeCards} = await import('../core/sdk.ts');
const {deliverOutbox} = await import('../core/conversation/connectors.ts');
const {addChannel} = await import('../core/channel.ts');
const {extensions} = await import('../core/extension-loader.ts');
const {default: feishu} = await import('../channels/feishu/channel.ts');
const {cardFor} = await import('../channels/feishu/cards.ts');
const {reactions} = await import('../channels/feishu/reactions.ts');
const space = 'team';
const config = {appId: 'bot', appSecret: 'unused', enabled: true, ownerId: 'owner'};
const origin = {platform: 'feishu', configSpace: space, appId: 'bot', isPrivate: true, chatId: 'chat', senderId: 'reader', senderType: 'user'};
let dispatcher;
const connect = async () => assert.equal(await restartConnectors(space, 'feishu'), true);
const invoke = (event_type, event) => dispatcher.invoke({schema: '2.0', header: {event_type, app_id: 'bot', tenant_key: 'team-id'}, event}, {needCheck: false});
const tap = (id, action, sender = 'reader', chat = 'chat') => invoke('card.action.trigger', {
 operator: {open_id: sender, union_id: 'union'}, context: {open_message_id: id, open_chat_id: chat}, action,
});
function send(messageId, rich, to = origin, opts = {}) {
 const id = enqueue(to, rich.title, {kind: 'notice', rich, ...opts});
 db.prepare("UPDATE outbox SET status='sent', platform_message_id=? WHERE id=?").run(messageId, id);
 const card = cardFor(db.prepare('SELECT * FROM outbox WHERE id=?').get(id), to);
 return {id, elements: card.body.elements};
}
let reads = 0;
const events = [], forms = [], messages = [], patches = [];
let offline = false;
const sent = [];
let failPatch = false, rejectCard = false;
before(async () => {
 addChannel(feishu);
 mock.method(lark.Client.prototype, 'request', async function (req) {
  assert.match(req.url, /bot\/v3\/info$/);
  this.im.message.create = async ({data}) => {
   sent.push(data);
   if (rejectCard && data.msg_type === 'interactive') return {code: 1234};
   return {code: 0, data: {message_id: 'sent-'+sent.length, chat_id:data.receive_id}};
  };
  this.im.message.patch = async req => { patches.push(req); return {code: failPatch ? 1234 : 0}; };
  this.drive.fileComment.batchQuery = async args => {
   assert.deepEqual(args.data.comment_ids, ['c']);
   reads++;
   return {code: 0, data: {items: [{comment_id: 'c', quote: 'selected', reply_list: {replies: [
    {reply_id: 'other'}, {reply_id: 'r', user_id: 'reader', content: {elements: [{text_run: {text: 'reply'}}]}},
   ]}}]}};
  };
  return {bot: {open_id: 'self'}};
 });
 mock.method(lark.WSClient.prototype, 'start', async opts => { dispatcher = opts.eventDispatcher; });
 mock.method(lark.WSClient.prototype, 'close', () => {});
 extensions.push(defineExtension({
  name: 'survey', channels: {feishu: {
   onEvent(ev) { events.push(ev); },
   onSubmit(ev) { if (offline) throw Object.assign(new Error('retry'),{statusCode: offline === true ? 503 : offline}); forms.push(ev); },
  }},
  inbound: {before(m) { messages.push(m); if (m.senderId === 'reader') return {drop: true}; }},
 }));
 extensions.push(defineExtension({name: 'other', channels: {feishu: {onSubmit() { forms.push('wrong extension'); }}}}));
 saveCredential(space, 'feishu', config);
 await connect();
});
after(async () => {
 saveCredential(space, 'feishu', {...config, enabled: false});
 await restartConnectors(space, 'feishu');
 mock.restoreAll();
 db.close();
 rmSync(root, {recursive: true, force: true});
});

test('document notifications are scoped to the live app and lazily resolve the selected text once', async () => {
 const data = {notice_meta: {file_type: 'docx', file_token: 'doc', from_user_id: {open_id: 'reader', union_id: 'union'}},
  is_mentioned: true, comment_id: 'c', reply_id: 'r', token: 'not-for-plugins'};
 const comment = x => invoke('drive.notice.comment_add_v1', x);
 await comment({...data, app_id: 'other'});
 await comment(data);
 await comment(data);
 assert.equal(events.length, 1);
 assert.equal(reads, 0);
 const {read, ...ev} = events[0];
 assert.deepEqual(ev, {platform: 'feishu', configSpace: space, appId: 'bot', senderId: 'reader', tenantId: 'team-id', unionId: 'union',
  eventId: ev.eventId, type: 'document.comment', data: {fileType: 'docx', fileToken: 'doc', commentId: 'c', replyId: 'r', mentioned: true}});
 assert.deepEqual(await read(), {text: 'reply', quote: 'selected'});
 await read();
 assert.equal(reads, 1);
});

const survey = {title: 'Survey', timeline: [{label: 'Opened', detail: 'Review', time: '10:00', state: 'active'}],
 form: {extension: 'survey', action: 'save', fields: [{name: 'note', label: 'Notes', required: true, multiline: true}]}};
test('the ordinary outbound policy also checks visible form and timeline text', () => {
 extensions.push(defineExtension({name: 'filter', outboundChecks: (_origin, body) => body.includes('held phrase') ? ['private'] : []}));
 try {
  for (const rich of [
   {...survey, subtitle: 'held phrase'},
   {...survey, image: {key:'img_example',alt:'held phrase'}},
   {...survey, timeline: [{label:'Stage',badge:'held phrase'}]},
   {...survey, timeline: [{label:'Stage',items:['held phrase']}]},
   {...survey, form: {...survey.form, fields:[{name:'x',label:'Stage',initial:'held phrase'}]}},
   {...survey, form: {...survey.form, fields:[{name:'x',label:'Stage',type:'select',options:[{value:'x',label:'held phrase'}]}]}},
   {...survey, timeline: [{label: 'Stage', detail: 'held phrase'}]},
   {...survey, form: {...survey.form, fields: [{name: 'n', label: 'Field', placeholder: 'held phrase'}]}},
  ]) {
   const id = enqueue(origin, 'Survey', {rich});
   assert.equal(db.prepare('SELECT status FROM outbox WHERE id=?').get(id).status, 'held');
  }
 } finally { extensions.pop(); }
});
test('a private form accepts only the original reader, chat, schema and destination plugin', async () => {
 const {id, elements} = send('form', survey);
 assert.equal(elements[0].tag, 'column_set');
 const form = elements.at(-1);
 assert.equal(form.tag, 'form');
 const button = form.elements.at(-1);
 assert.equal(button.form_action_type, 'submit');
 const action = {name: button.name, form_value: {note: '批准 123456'}};
 for (const invalid of [
  tap('form', action, 'owner'), tap('form', action, 'reader', 'other'),
  tap('form', {...action, name: 'old'}), tap('form', {...action, form_value: {note: ' '}}),
  tap('form', {...action, form_value: {note: 'valid', extra: 'x'}}),
 ]) assert.equal((await invalid).toast.type, 'error');
 assert.equal(forms.length, 0);
 const answers = await Promise.all([tap('form', action), tap('form', action)]);
 assert.equal(answers[0].toast.type, 'success');
 assert.equal(answers[1].toast.type, 'info');
 assert.equal(forms.length, 1);
 assert.deepEqual(forms[0], {platform: 'feishu', configSpace: space, appId: 'bot', senderId: 'reader', unionId: 'union',
  tenantId: 'team-id', chatId: 'chat', messageId: 'form', outboxId: id, action: 'save', values: action.form_value});
 assert.equal(messages.length, 0);
});

test('a failed form is sealed and replayed after reconnect, then its contents are removed', async () => {
 const {id, elements} = send('retry', survey);
 const action = {name: elements.at(-1).elements.at(-1).name, form_value: {note: 'private feedback'}};
 offline = true;
 assert.equal((await tap('retry', action)).toast.type, 'info');
 const saved = () => db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload;
 assert.ok(saved() && !saved().includes('private feedback'));
 offline = false;
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
 await connect();
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(saved(), null);
 assert.equal(forms.length, 2);
 assert.equal(forms.at(-1).outboxId, id);
 assert.equal(patches.length, 1);
 await connect();
 assert.equal(forms.length, 2);
});

test('permanent form errors clear the submission and transient errors stop after backoff',async()=>{
 const pending = id => db.prepare('SELECT payload,retry_at FROM feishu_card_taps WHERE outbox=?').get(id);
 const submit = async (messageId,status) => {
  const {id,elements}=send(messageId,survey);
  offline=status;
  const action={name:elements.at(-1).elements.at(-1).name,form_value:{note:'fixture'}};
  const result=await tap(messageId,action);
  assert.equal(result.toast.type,status===403?'error':'info');
  return id;
 };
 try {
  assert.equal(pending(await submit('denied',403)).payload,null);
  const id=await submit('busy',429);
  for(let i=1;i<8 && pending(id).payload;i++){
   assert.ok(pending(id).retry_at >= Date.now()+30000*2**(i-1)-2000);
   db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
   await connect();
   await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(pending(id).payload,null);
 } finally {offline=false;}
});

test('reply buttons deliver server-side text once through inbound and preserve reader identity', async () => {
 const {id} = send('reply', {title: 'Choose', buttons: [{label: 'One', reply: 'first'}]});
 const action = {value: {outbox: id, reply: 0, text: 'forged'}};
 assert.equal((await tap('reply', action)).toast.type, 'success');
 assert.equal((await tap('reply', action)).toast.type, 'info');
 assert.equal(messages.length, 1);
 assert.equal(messages[0].text, 'first');
 assert.equal(messages[0].senderId, 'reader');
});

test('a restart after recording a private reply resumes only an unfinished message', async () => {
 const {id} = send('interrupted', {title: 'Choose', buttons: [{label: 'One', reply: 'resume'}]});
 const messageId = 'cardtap-' + id;
 record(space, config.appId, {
  messageId, chatId: 'chat', senderId: 'reader', senderName: '', senderType: 'user', text: 'resume',
  mentions: ['self'], replyTo: 'interrupted', isPrivate: true, created: now(), source: 'event',
 }, 'self', 'owner');
 const action = {value: {outbox: id, reply: 0}};
 assert.equal((await tap('interrupted', action)).toast.type, 'success');
 assert.equal(messages.at(-1).text, 'resume');
 assert.equal(db.prepare('SELECT handled FROM chat_messages WHERE message_id=?').get(messageId).handled, 'ignored');
});

test('replay never promotes a previous recipient when the bot owner changes', async () => {
 const {id, elements} = send('changed', survey);
 offline = true;
 await tap('changed', {name: elements.at(-1).elements.at(-1).name, form_value: {note: 'test'}});
 offline = false;
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
 saveCredential(space, 'feishu', {...config, ownerId: 'reader'});
 await connect();
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload, null);
 assert.equal(forms.length, 2);
 saveCredential(space, 'feishu', config);
 await connect();
});

test('approval callbacks retain owner checks and existing task decisions', async () => {
 const ref = 'deadbeef-1234';
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,'Review','','awaiting_approval','work','{}',?,?)")
  .run(ref, 'private', now(), now());
 const {id, elements} = send('decision', survey, {...origin, senderId: 'owner'}, {kind: 'approval', ref});
 assert.ok(!elements.some(e => e.tag === 'form'));
 const action = {value: {outbox: id, choice: 'yes'}};
 assert.equal((await tap('decision', action)).toast.type, 'error');
 assert.equal((await tap('decision', action, 'owner')).toast.type, 'success');
 assert.equal((await tap('decision', action, 'owner')).toast.type, 'info');
 const task = db.prepare('SELECT status,origin FROM tasks WHERE id=?').get(ref);
 assert.equal(task.status, 'queued');
 assert.equal(JSON.parse(task.origin).ownerApproved, true);
 assert.equal(messages.at(-1).text, '批准 deadbeef');
});

test('reaction removal uses the bot-specific receipt, including a fallback emoji after reconnect', async () => {
 const deleted = [];
 const client = () => ({im: {messageReaction: {
  async create({data}) { return data.reaction_type.emoji_type === 'OnIt' ? {code: 0, data: {reaction_id: 'receipt'}} : {code: 1}; },
  async delete({path}) { deleted.push(path); return {code: 0}; },
 }}});
 assert.equal(await reactions(client).react(config, 'm', 'Fallback'), true);
 assert.equal(await reactions(client).unreact({appId: 'other'}, 'm', 'Fallback'), false);
 assert.equal(await reactions(client).unreact(config, 'm', 'Fallback'), true);
 assert.equal(await reactions(client).unreact(config, 'm', 'Fallback'), false);
 assert.deepEqual(deleted, [{message_id: 'm', reaction_id: 'receipt'}]);
});

const options = [{label:'North',value:'n'}, {label:'South',value:'s'}];
const detail = {
 title:'Plan', subtitle:'This week', image:{key:'img_fixture',alt:'Map',caption:'Route'},
 timeline:[{label:'Route',badge:'Draft',items:['Lakes','Hills']}],
 form:{extension:'survey',action:'plan', fields:[
  {type:'select',name:'zone',label:'Zone',required:true,options,initial:'s'},
  {type:'multiSelect',name:'visits',label:'Visits',required:true,options,initial:['s','n']},
  {type:'checkbox',name:'confirm',label:'Confirm',required:true,initial:false},
  {type:'checkbox',name:'rain',label:'Rain'},
  {name:'note',label:'Notes',initial:'Route 1'},
 ]},
};
const row = id => db.prepare('SELECT * FROM outbox WHERE id=?').get(id);

test('delivery → native components → typed responses with one validated submission',async()=>{
 assert.ok(supportsCard('feishu','image','timeline','text','select','multiSelect','checkbox'));
 assert.equal(supportsCard('missing','image'),false);
 const id=enqueue(origin,'Plan: reply with a route.',{kind:'notice',rich:detail});
 const messageId=await feishu.deliver(config,origin,row(id),[],[]);
 db.prepare("UPDATE outbox SET status='sent',platform_message_id=? WHERE id=?").run(messageId,id);
 const packet=sent.at(-1);
 assert.equal(packet.msg_type,'interactive');
 const {header,body}=JSON.parse(packet.content);
 assert.equal(header.subtitle.content,'This week');
 assert.equal(body.elements[0].img_key,'img_fixture');
 assert.match(packet.content,/Lakes/);
 assert.match(packet.content,/Draft/);
 const fields=body.elements.at(-1).elements;
 assert.equal(fields.find(f=>f.tag==='select_static').initial_option,'s');
 assert.deepEqual(fields.find(f=>f.tag==='multi_select_static').selected_values,['s','n']);
 assert.equal(fields.find(f=>f.tag==='checker').checked,false);
 assert.equal(fields.find(f=>f.tag==='input').default_value,'Route 1');
 const valid={zone:'n',visits:['s','n'],confirm:true,note:'Hello'};
 const submit=form_value=>tap(messageId,{name:fields.at(-1).name,form_value});
 const before=forms.length;
 for(const malformed of [{zone:'x'},{zone:['s']},{visits:'s'},{visits:[]},{visits:['n','n']},{visits:['x']},
  {confirm:'true'},{confirm:false},{rain:null},{hidden:true},{note:{}}]){
  assert.equal((await submit({...valid,...malformed})).toast.type,'error');
 }
 assert.equal(forms.length,before);
 assert.equal((await submit(valid)).toast.type,'success');
 assert.equal((await submit(valid)).toast.type,'info');
 assert.equal(forms.length,before+1);
 assert.deepEqual(forms.at(-1).values,{zone:'n',note:'Hello'});
 assert.deepEqual(forms.at(-1).selections,{visits:['s','n']});
 assert.deepEqual(forms.at(-1).checks,{confirm:true,rain:false});
 assert.throws(()=>forms.at(-1).selections.visits.push('x'));
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload,null);
});

test('unsupported components, invalid defaults, oversized cards and explicit refusals use the supplied body',async()=>{
 addChannel({id:'basic',cards:['text','buttons']});
 const plain='A complete alternative';
 const basic={...origin,platform:'basic'};
 assert.equal(supportsCard('basic','text','checkbox'),false);
 const fallback=row(enqueue(basic,plain,{rich:{title:'Test',form:detail.form}}));
 assert.equal(fallback.body,plain);
 assert.equal(fallback.rich,null);
 const select=detail.form.fields[0];
 for(const fields of [[select,select],[{...select,name:'__proto__'}],[{...select,initial:'bad'}],
   [{...select,options:[options[0],options[0]]}],[{...select,type:'unknown'}]]){
  const form={...detail.form,fields};
  assert.equal(parseCardValues(form,{}),null);
  assert.equal(row(enqueue(origin,plain,{rich:{title:'Bad form',form}})).rich,null);
 }
 extensions.push(defineExtension({name:'rewrite',outbound:text=>text.replace('survey','other')}));
 try {
  assert.equal(row(enqueue(origin,plain,{rich:detail})).rich,null);
 } finally { extensions.pop(); }
 const buttons=[{label:'A',reply:'A'},{label:'B',reply:'B'}];
 const layout=row(enqueue(origin,plain,{rich:{title:'Actions',buttons,buttonLayout:'column'}}));
 assert.equal(cardFor(layout,origin).body.elements.length,2);
 const many=row(enqueue(origin,plain,{rich:{...detail,lines:['x'.repeat(30000)]}}));
 assert.equal(cardFor(many,origin),null);
 assert.equal(cardFor(layout,{...origin,isPrivate:false}),null);
 const before=sent.length;
 rejectCard=true;
 try { await feishu.deliver(config,origin,layout,[],[]); } finally { rejectCard=false; }
 assert.deepEqual(sent.slice(before).map(r=>r.msg_type),['interactive','post']);
 assert.ok(sent.at(-1).content.includes(plain));
});

test('a rejected redraw cannot replace the saved schema, and successful updates invalidate old submissions',async()=>{
 const {id,elements}=send('redraw',survey);
 const original=row(id).rich;
 const previous=elements.at(-1).elements.at(-1).name;
 const before=patches.length;
 extensions.push(defineExtension({name:'filter',outboundChecks:(_origin,text)=>text.includes('held phrase')?['held']:[]}));
 try {
  assert.equal(await redrawSent(id,{...detail,subtitle:'held phrase'},'Plan'),false);
  assert.equal(patches.length,before);
 } finally { extensions.pop(); }
 failPatch=true;
 try { assert.equal(await redrawSent(id,detail,'Plan'),false); } finally { failPatch=false; }
 assert.equal(row(id).rich,original);
 assert.equal(await redrawSent(id,detail,'Plan'),true);
 assert.equal(JSON.parse(row(id).rich).subtitle,detail.subtitle);
 assert.equal((await tap('redraw',{name:previous,form_value:{note:'stale'}})).toast.type,'error');
});

test('replay and redraw stop when the channel subject has a new member identity',async()=>{
 const {actorForUserId,bindChannelMember,unbindChannelMember}=await import('../core/sdk.ts');
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space,'Team',now());
 for(const user of ['first','second']){
  db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,'member',?,?)").run(user,user,now(),now());
  db.prepare("INSERT INTO space_members VALUES(?,?,'member',?)").run(space,user,now());
 }
 const owner=actorForUserId('owner');
 bindChannelMember(owner,origin,'first');
 const before=forms.length;
 const {id,elements}=send('account',survey,{...origin,teamUserId:'first',teamAdmission:'delegated'});
 offline=true;
 const action={name:elements.at(-1).elements.at(-1).name,form_value:{note:'draft'}};
 assert.equal((await tap('account',action)).toast.type,'info');
 offline=false;
 unbindChannelMember(owner,origin,'first');
 bindChannelMember(owner,origin,'second');
 assert.equal(await redrawSent(id,survey,'updated'),false);
 assert.equal((await tap('account',action)).toast.type,'error');
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(id);
 await connect();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(forms.length,before);
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(id).payload,null);
});

test('remote image references use a link without downloading data or losing card text',()=>{
 for(const url of ['javascript:alert(1)','https://user:pass@example.org/','file:///tmp/file']){
  const id=enqueue({...origin,isPrivate:false},'Report',{kind:'message',rich:{title:'Report',groupCard:true,links:[{label:'Open',url}]}});
  assert.equal(db.prepare('SELECT rich FROM outbox WHERE id=?').get(id).rich,null);
 }
 const item={title:'Report',tag:'Weekly',subtitle:'Live',image:{url:'https://example.org/chart',alt:'Chart'}};
 const {elements}=send('linked-chart',item);
 assert.ok(JSON.stringify(elements).includes('https://example.org/chart'));
 assert.ok(!elements.some(element=>element.tag==='img'));
 for (const url of ['file:///tmp/chart','http://example.org/','https://user:pass@example.org/']) {
  const id=enqueue(origin,'Report',{rich:{...item,image:{url,alt:'Chart'}}});
  assert.equal(db.prepare('SELECT rich FROM outbox WHERE id=?').get(id).rich,null);
 }
});

test('explicit card closure confirms interactive delivery, preserves controls on plain-text fallback, and rejects untyped states', async () => {
 // Mark leftover pending rows from earlier tests so deliverOutbox drains cleanly in one pass.
 db.prepare("UPDATE outbox SET status='blocked' WHERE status='pending'").run();
 const deliverOne = async (rich, opts = {}, to = origin) => {
  const id = enqueue(to, rich.title, {kind: 'notice', rich, ...opts});
  await deliverOutbox();
  return row(id);
 };
 const baseCard = {
  title: 'Review',
  supersedeKey: 'confirm-delivery',
  issuer: 'survey',
  buttons: [{label: 'Confirm', reply: 'Confirm'}],
 };

 // Reject untyped / free-form closure state in both enqueue and closeCards.
 const badEnq = enqueue(origin, 'Bad', {kind: 'notice', rich: {...baseCard, closedState: 'free form text'}});
 assert.equal(row(badEnq).rich, null);
 const badClose = await closeCards({
  platform: 'feishu', configSpace: space, appId: 'bot',
  recipient: {chatId: 'chat', senderId: 'reader'},
  issuer: 'survey', supersedeKey: 'confirm-delivery', state: 'free form text',
 });
 assert.equal(badClose.closed, 0);
 assert.equal(badClose.skippedReason, 'invalid_target');

 // Deliver card #1 as an interactive card.
 const first = await deliverOne(baseCard);
 assert.equal(first.status, 'sent');
 assert.equal(first.delivered_as_card, 1);

 // Held replacement must NOT close card #1.
 extensions.push(defineExtension({name: 'hold-check', outboundChecks: (_o, body) => body.includes('secret-hold') ? ['held'] : []}));
 let heldId;
 try {
  heldId = enqueue(origin, 'secret-hold', {kind: 'notice', rich: {...baseCard, title: 'secret-hold'}});
  assert.equal(row(heldId).status, 'held');
 } finally { extensions.pop(); }
 const heldRes = await closeCards({
  platform: 'feishu', configSpace: space, appId: 'bot',
  recipient: {chatId: 'chat', senderId: 'reader'},
  issuer: 'survey', supersedeKey: 'confirm-delivery', replacedByOutboxId: heldId, state: 'superseded',
 });
 assert.equal(heldRes.closed, 0);
 assert.equal(heldRes.skippedReason, 'replacement_not_delivered');

 // Scheduled (future not_before) replacement still pending must NOT close card #1.
 const schedId = enqueue(origin, 'Future', {
  kind: 'notice', rich: baseCard, notBefore: new Date(Date.now() + 3600_000).toISOString(),
 });
 await deliverOutbox();
 assert.equal(row(schedId).status, 'pending');
 const schedRes = await closeCards({
  platform: 'feishu', configSpace: space, appId: 'bot',
  recipient: {chatId: 'chat', senderId: 'reader'},
  issuer: 'survey', supersedeKey: 'confirm-delivery', replacedByOutboxId: schedId, state: 'superseded',
 });
 assert.equal(schedRes.closed, 0);
 assert.equal(schedRes.skippedReason, 'replacement_not_delivered');

 // Plain-text fallback replacement (interactive card refused by platform) must leave card #1 intact.
 rejectCard = true;
 let fallbackRow;
 try { fallbackRow = await deliverOne(baseCard); } finally { rejectCard = false; }
 assert.equal(fallbackRow.status, 'sent');
 assert.equal(fallbackRow.delivered_as_card, 0);
 const fallbackRes = await closeCards({
  platform: 'feishu', configSpace: space, appId: 'bot',
  recipient: {chatId: 'chat', senderId: 'reader'},
  issuer: 'survey', supersedeKey: 'confirm-delivery', replacedByOutboxId: fallbackRow.id, state: 'superseded',
 });
 assert.equal(fallbackRes.closed, 0);
 assert.equal(fallbackRes.skippedReason, 'replacement_not_card');
 assert.equal(JSON.parse(row(first.id).rich).closedState, undefined);

 // Confirmed interactive card replacement closes card #1 cleanly.
 const second = await deliverOne({...baseCard, title: 'Review v2'});
 assert.equal(second.status, 'sent');
 assert.equal(second.delivered_as_card, 1);
 const closed = await closeCards({
  platform: 'feishu', configSpace: space, appId: 'bot',
  recipient: {chatId: 'chat', senderId: 'reader'},
  issuer: 'survey', supersedeKey: 'confirm-delivery', replacedByOutboxId: second.id, state: 'superseded',
 });
 assert.equal(closed.closed, 1);
 assert.deepEqual(closed.closedIds, [first.id]);
 assert.equal(closed.patched, 1);
 assert.equal(JSON.parse(row(first.id).rich).closedState, 'superseded');
 assert.equal(JSON.parse(row(second.id).rich).closedState, undefined);

 // Tapping the closed card #1 returns localized grey card without invoking inbound.
 const beforeMsgs = messages.length;
 const staleTap = await tap(first.platform_message_id, {value: {outbox: first.id, reply: 0}});
 assert.equal(staleTap.toast.type, 'info');
 assert.match(staleTap.toast.content, /已由新版取代/);
 assert.equal(staleTap.card?.data?.header?.template, 'grey');
 assert.equal(messages.length, beforeMsgs);
});

test('explicit card closure scales past 12 rows in send order, isolates issuers, and invalidates callbacks across failed patch and late retry', async () => {
 const deliverCard = async rich => {
  const id = enqueue(origin, rich.title, {kind: 'notice', rich});
  await deliverOutbox();
  return row(id);
 };

 // Two older cards from issuer 'survey' on topic 'busy-topic'
 const old1 = await deliverCard({...survey, title: 'Survey #1', supersedeKey: 'busy-topic'});
 const old2 = await deliverCard({...survey, title: 'Survey #2', supersedeKey: 'busy-topic'});

 // 16 unrelated delivered cards after them (exceeds any global LIMIT 12)
 for (let i = 0; i < 16; i++) {
  await deliverCard({title: `Noise ${i}`, issuer: 'noise', supersedeKey: `noise-${i}`, buttons: [{label: 'Ok', reply: 'Ok'}]});
 }

 // Separate issuer ('other') on the exact same topic & recipient must remain untouched
 const otherForm = {
  title: 'Other Issuer',
  supersedeKey: 'busy-topic',
  form: {extension: 'other', action: 'keep', fields: [{name: 'note', label: 'Note', required: true}]},
 };
 const otherRow = await deliverCard(otherForm);

 const res = await closeCards({
  platform: 'feishu', configSpace: space, appId: 'bot',
  recipient: {chatId: 'chat', senderId: 'reader'},
  issuer: 'survey', supersedeKey: 'busy-topic', state: 'expired',
 });
 assert.equal(res.closed, 2);
 assert.deepEqual(res.closedIds, [old1.id, old2.id]);
 assert.equal(JSON.parse(row(otherRow.id).rich).closedState, undefined);

 // Failed patch + late retry: local invalidation still blocks immediate taps AND queued replay.
 const retryRow = await deliverCard({...survey, title: 'Retry Survey', supersedeKey: 'late-retry'});
 const retryCard = cardFor(retryRow, origin);
 const submitBtn = retryCard.body.elements.at(-1).elements.at(-1);
 const action = {name: submitBtn.name, form_value: {note: 'queued before close'}};

 const formsBefore = forms.length;
 offline = true;
 const queued = await tap(retryRow.platform_message_id, action);
 assert.equal(queued.toast.type, 'info');
 assert.ok(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(retryRow.id).payload);

 failPatch = true;
 const closeFailedPatch = await closeCards({
  platform: 'feishu', configSpace: space, appId: 'bot',
  recipient: {chatId: 'chat', senderId: 'reader'},
  issuer: 'survey', supersedeKey: 'late-retry', state: 'cancelled',
 });
 assert.equal(closeFailedPatch.closed, 1);
 assert.equal(closeFailedPatch.patched, 0);
 assert.equal(closeFailedPatch.patchFailed, 1);

 // Even though remote patch failed, immediate callback is already rejected locally.
 const afterFailedPatchTap = await tap(retryRow.platform_message_id, action);
 assert.equal(afterFailedPatchTap.toast.type, 'info');
 assert.match(afterFailedPatchTap.toast.content, /已取消/);

 // Late retry when handler and patcher recover must NOT invoke onSubmit, clears payload, and patches closed card.
 offline = false;
 failPatch = false;
 const patchesBeforeReplay = patches.length;
 db.prepare('UPDATE feishu_card_taps SET retry_at=0 WHERE outbox=?').run(retryRow.id);
 await connect();
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(forms.length, formsBefore);
 assert.equal(db.prepare('SELECT payload FROM feishu_card_taps WHERE outbox=?').get(retryRow.id).payload, null);
 assert.equal(patches.length, patchesBeforeReplay + 1);
 assert.equal(JSON.parse(patches.at(-1).data.content).header.template, 'grey');
});

test('closing an approval card UI preserves pending task and op_approval decisions', async () => {
 const taskId = 'cafe1234-5678';
 const opId = 'ab12cd';
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run(space, 'Team', now());
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,?,'','awaiting_approval','work','{}',?,?)")
  .run(taskId, space, 'Approval Task', now(), now());
 db.prepare("INSERT INTO op_approvals(id,task_id,tool,fingerprint,summary,status,created) VALUES(?,?,?,?,?,'pending',?)")
  .run(opId, taskId, 'github', 'fp-1', 'Merge PR', now());

 const ownerOrigin = {...origin, senderId: 'owner'};
 const taskCardId = enqueue(ownerOrigin, 'Approval body', {
  taskId, kind: 'approval', ref: taskId, rich: {title: 'Task Approval', issuer: 'approvals', supersedeKey: 'appr-1'},
 });
 const opCardId = enqueue(ownerOrigin, 'Op Approval body', {
  taskId, kind: 'opapproval', ref: opId, rich: {title: 'Op Approval', issuer: 'approvals', supersedeKey: 'appr-1'},
 });
 await deliverOutbox();
 const taskCardRow = row(taskCardId);
 const opCardRow = row(opCardId);
 assert.equal(taskCardRow.status, 'sent');
 assert.equal(opCardRow.status, 'sent');
 assert.equal(taskCardRow.delivered_as_card, 1);
 assert.equal(opCardRow.delivered_as_card, 1);

 const closed = await closeCards({
  platform: 'feishu', configSpace: space, appId: 'bot',
  recipient: {chatId: 'chat', senderId: 'owner'},
  issuer: 'approvals', supersedeKey: 'appr-1', state: 'expired',
 });
 assert.equal(closed.closed, 2);

 // Tapping closed approval card is blocked, while the underlying pending approval decisions stay intact.
 const tapped = await tap(taskCardRow.platform_message_id, {value: {outbox: taskCardId, choice: 'yes'}}, 'owner');
 assert.equal(tapped.toast.type, 'info');
 assert.match(tapped.toast.content, /已过期/);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId).status, 'awaiting_approval');
 assert.equal(db.prepare('SELECT status FROM op_approvals WHERE id=?').get(opId).status, 'pending');
});
