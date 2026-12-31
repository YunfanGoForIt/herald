import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {join,resolve} from 'node:path';
import Fastify from 'fastify';
import {build} from 'vite';

const root=mkdtempSync(join(tmpdir(),'external-portal-'));
const plugins=join(root,'extensions');
const portal=join(plugins,'team-portal');
const consumer=join(plugins,'report');
const sdk=(...args)=>execFileSync(process.execPath,['scripts/sdk.mjs',...args],{encoding:'utf8',stdio:'pipe'});
process.env.HERALD_KEY=join(root,'key');
process.env.HERALD_DATA=join(root,'data');
process.env.HERALD_PROFILE=JSON.stringify({agent:{name:'Helper'},owner:{name:'Owner'},extensions:[]});
process.env.HERALD_EXTENSIONS=plugins;
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db}=await import('../core/store.ts');
const {loadExtensions,mountRoutes,startExtensions,stopExtensions}=await import('../core/extensions.ts');
const app=Fastify();
after(async()=>{
 await app.close();
 await stopExtensions();
 db.close();
 rmSync(root,{recursive:true,force:true});
});

test('external checkout → typecheck → same SDK registry → restricted routes → dashboard bundle',async()=>{
 sdk('init',portal);
 assert.match(sdk('check',portal),/SDK check: OK/);
 // Exercise the archive as a downstream checkout would. Reuse the host's installed
 // dependencies, but resolve SDK types only from the unpacked package.
 const modules=join(portal,'node_modules');
 const dest=join(modules,'@herald','sdk');
 mkdirSync(dest,{recursive:true});
 const pkg=JSON.parse(readFileSync(join(portal,'package.json'),'utf8'));
 const hostPackage=JSON.parse(readFileSync('package.json','utf8'));
 assert.deepEqual(pkg.engines,hostPackage.engines);
 assert.equal(pkg.packageManager,hostPackage.packageManager);
 const archive=join(portal,pkg.devDependencies['@herald/sdk'].slice(5));
 execFileSync('tar',['-xzf',archive,'-C',dest,'--strip-components=1']);
 assert.deepEqual(JSON.parse(readFileSync(join(dest,'package.json'),'utf8')).engines,hostPackage.engines);
 for(const dep of ['@types','fastify','react','zod']) symlinkSync(join(process.cwd(),'node_modules',dep),join(modules,dep),'dir');
 writeFileSync(join(portal,'card-test.ts'),`
  import {enqueue,closeCards,supportsCard,decisions,hookOrigin,type Actor,type DecisionInput,type ExtensionMcpServer,type ExtensionTool,type SdkFeature} from '@herald/sdk';
  export const required: SdkFeature[] = ['web.chat-aside','channel.supersede','channel.close','hooks.tools','team.decisions','mcp.sources','web.conditional-slots'];
  export const hook = hookOrigin('desk',{id:'sender'},'event','west');
  export const server:ExtensionMcpServer = {name:'docs',command:'node',audience:['member'],sources:['hook:desk:west']};
  export const tool:ExtensionTool = {hookOnly:true,description:'Acknowledge',inputSchema:{type:'object'},run:async w=>w.task_id};
  export const submit = (actor:Actor,value:DecisionInput)=>decisions.submit(actor,value).decidedAt;
  export const pending = (actor:Actor)=>decisions.list(actor).items.map(row=>decisions.get(actor,row));
  export const expire = (id:string) => closeCards({origin:{platform:'chat',configSpace:'a',appId:'bot',senderId:'u',chatId:'x',isPrivate:true},issuer:'calendar',outboxIds:[id],state:'expired'});
  export const notify = (origin: {platform:string}) => supportsCard(origin.platform,'supersede') &&
   enqueue(origin,'Choose',{cardIssuer:'calendar',rich:{
    title:'Choose',supersedeKey:'meeting',buttons:[{label:'Tomorrow',reply:'Tomorrow'}],
   }});
 `);
 const driver=join(portal,'web','type-test.tsx');
 writeFileSync(driver, `
  import type {} from '../card-test';
  import {instanceShmDir} from '@herald/sdk/driver';
  import {defineWebExtension, t} from '@herald/sdk/web';
  export const temp=()=>instanceShmDir();
  export const conditional = defineWebExtension({
   slots:{chatAside:{visible:(state,ctx)=>!ctx.shared && !!state.actor,badge:state=>state.questions?.length||0,
    component:({threadId,onClose})=><button onClick={onClose}>{threadId}</button>}}
  });
  export default defineWebExtension({
   slots:{chatAside:({threadId,spaceId,canWrite,onClose})=>
    <button type="button" disabled={!canWrite} onClick={onClose}>{t('Done','完成')} {spaceId} / {threadId}</button>}
  });
 `);
 execFileSync('node_modules/.bin/tsc',['-p',portal,'--skipLibCheck','false'],{encoding:'utf8'});
 mkdirSync(consumer);
 writeFileSync(join(consumer,'extension.json'),JSON.stringify({name:'report',description:'Second plugin',version:'1.0.0',herald:'>=0.2'}));
 writeFileSync(join(consumer,'index.mjs'),`
  import {defineExtension,requireService,requireRole} from '#herald/sdk';
  export default defineExtension({
   routes(app) {
    app.get('/api/report', async req => requireService('team-portal','summary','^1.0').summary(requireRole(req,['member'])));
   }
  });
 `);
 const plugins = await loadExtensions();
 assert.deepEqual(plugins.map(e=>e.name).sort(),['report','team-portal']);
 const host = await import('../core/sdk.ts');
 host.db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES('member','Member','member',?,?)").run(host.now(),host.now());
 host.db.prepare("INSERT INTO space_members VALUES('shared','member','member',?)").run(host.now());
 // Keep the published import surface available for existing component checkouts.
 for (const key of ['teamContext','bindChannelMember','teamTasks','webChat','supportsSdk','hookLimits','executionProfiles',
   'savePersonalSkill','readPersonalSkill','listPersonalSkills','removePersonalSkill','effectiveCacheTtlMs','INSTANCE_TAG','instanceShmDir','listeners','resolvedAgentName','personalOnboarded','registerTaskRole',
   'can','disclosable','redact','taint','ownerInbox','ownerReleased','notifyOwner','ownerDestination','kick']) {
  assert.ok(Object.hasOwn(host,key),key);
 }
 app.addHook('onRequest',async req=>{
  if (req.headers['x-fixture']) host.setActor(req,{role:'member',userId:'member',spaces:['shared'],isOwner:false});
 });
 mountRoutes(app);
 await startExtensions();
 assert.equal((await app.inject({url:'/api/report'})).statusCode,401);
 for(const url of ['/api/report','/api/team-portal/summary']){
  const result=await app.inject({url,headers:{'x-fixture':'member'}});
  assert.deepEqual(result.json(),{spaces:1});
 }
 assert.equal(host.getService('team-portal','summary','^2.0'),undefined);
 assert.throws(()=>host.requireService('team-portal','missing','*'),{statusCode:503});
 assert.deepEqual(host.listServices(),[{provider:'team-portal',name:'summary',version:'1.0.0'}]);
 for(const spaces of [[],['shared']]){
  const scope=host.taskVisibility({role:'owner',isOwner:true,userId:'owner',spaces});
  assert.notEqual(scope.sql,'1');
  assert.deepEqual(scope.params,spaces);
 }
 const workspace = () => app.inject({url:'/api/team-portal/workspace', headers:{'x-fixture':'member'}});
 assert.deepEqual((await workspace()).json(),{sharedSpaces:[], conversations:[], active:[]});
 host.db.prepare("UPDATE users SET status='disabled' WHERE id='member'").run();
 assert.equal((await workspace()).statusCode,403);
 const bundle=await build({logLevel:'error',build:{write:false,minify:false}});
 assert.ok(bundle.output.some(chunk=>chunk.type==='chunk'&&chunk.code.includes('Visible spaces:')));
});

test('SDK check rejects incompatible versions and invalid precompiled entrypoints without executing them',()=>{
 const file=join(consumer,'extension.json');
 const manifest=JSON.parse(readFileSync(file,'utf8'));
 assert.ok(JSON.parse(sdk('features')).features.includes('chat.shared'));
 writeFileSync(file,JSON.stringify({...manifest,requiresSdk:['nonexistent.required']}));
 assert.throws(()=>sdk('check',consumer),e=>String(e.stderr).includes('nonexistent.required'));
 writeFileSync(file,JSON.stringify({...manifest,herald:'^9.0.0'}));
 assert.throws(()=>sdk('check',consumer),e=>String(e.stderr).includes('9.0.0'));
 writeFileSync(file,JSON.stringify(manifest));
 writeFileSync(join(consumer,'index.mjs'),'export default {');
 assert.throws(()=>sdk('check',consumer),e=>e.status!==0);
});

test('standalone typed entry points work without a parent package scope',async()=>{
 const dir=join(root,'independent');
 mkdirSync(dir);
 writeFileSync(join(dir,'extension.json'),JSON.stringify({name:'independent',version:'1.0.0',description:'Standalone',herald:'>=0.2'}));
 writeFileSync(join(dir,'index.ts'),`
  import {defineExtension, type Actor} from '@herald/sdk';
  const view = (user: Actor) => ({role:user.role});
  export default defineExtension({stateForActor:view});
 `);
 assert.match(sdk('check',dir),/SDK check: OK/);
 const {readExtension}=await import('../core/extension-loader.ts');
 const extension=await readExtension(dir);
 assert.deepEqual(extension.stateForActor({role:'member'}),{role:'member'});
});

test('external host harness is discovered and its driver can resolve the lightweight SDK',async()=>{
 const directory=join(root,'runners','sample-driver');
 mkdirSync(join(directory,'web'),{recursive:true});
 writeFileSync(join(directory,'harness.json'),JSON.stringify({name:'sample-driver',description:'Driver',version:'1.0.0',herald:'>=0.2.1',requiresSdk:['harness.driver']}));
 writeFileSync(join(directory,'harness.ts'),`
  import {defineHarness} from '@herald/sdk';
  export default defineHarness({
   id:'sample-driver',label:'Sample',ready:()=>({ok:true}),hasSession:()=>false,
   launch:{where:'host',driver:import.meta.dirname+'/driver.mjs'},
  });
 `);
 writeFileSync(join(directory,'web/index.tsx'),`
  import {defineWebExtension} from '@herald/sdk/web';
  export default defineWebExtension({connectors:{sample:()=> <span>External driver settings</span>}});
 `);
 writeFileSync(join(directory,'driver.mjs'),`
  import {root,instanceShmDir} from '@herald/sdk/driver';
  import {statSync} from 'node:fs';
  const dir=instanceShmDir();
  if (!root || dir!==instanceShmDir() || statSync(dir).mode & 0o077) process.exit(2);
  console.log('driver initialized');
 `);
 process.env.HERALD_HARNESSES=join(root,'runners');
 const {harnessDirs}=await import('../core/extension-paths.ts');
 assert.throws(()=>harnessDirs(['/host/sample-driver'],directory,''),/duplicate/);
 assert.deepEqual(harnessDirs(['/host/sample-driver'],directory,'sample-driver'),[directory]);
 const invalid=join(directory,'login.mjs');
 writeFileSync(invalid,'export const broken = ;');
 assert.throws(()=>sdk('check-harness',directory),err=>err.status!==0);
 rmSync(invalid);
 assert.match(sdk('check-harness',process.env.HERALD_HARNESSES),/SDK check: OK/);
 const {loadHarnesses,harnessOf}=await import('../core/harness.ts');
 await loadHarnesses();
 const harness=harnessOf('sample-driver');
 assert.equal(harness.dir,directory);
 assert.match(execFileSync(process.execPath,['--import',resolve('core/sdk/register.ts'),harness.launch.driver],
  {encoding:'utf8',cwd:directory}),/driver initialized/);
 const bundle=await build({logLevel:'error',build:{write:false,minify:false}});
 assert.ok(bundle.output.some(chunk=>chunk.type==='chunk' && chunk.code.includes('External driver settings')));
});
