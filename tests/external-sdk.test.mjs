import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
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
 const archive=join(portal,pkg.devDependencies['@herald/sdk'].slice(5));
 execFileSync('tar',['-xzf',archive,'-C',dest,'--strip-components=1']);
 for(const dep of ['@types','fastify','react','zod']) symlinkSync(join(process.cwd(),'node_modules',dep),join(modules,dep),'dir');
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
 // Keep the published import surface available for existing component checkouts.
 for (const key of ['INSTANCE_TAG','instanceShmDir','listeners','resolvedAgentName','personalOnboarded','registerTaskRole',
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
 const bundle=await build({logLevel:'error',build:{write:false,minify:false}});
 assert.ok(bundle.output.some(chunk=>chunk.type==='chunk'&&chunk.code.includes('Visible spaces:')));
});

test('SDK check rejects incompatible versions and invalid precompiled entrypoints without executing them',()=>{
 const file=join(consumer,'extension.json');
 const manifest=JSON.parse(readFileSync(file,'utf8'));
 writeFileSync(file,JSON.stringify({...manifest,herald:'^9.0.0'}));
 assert.throws(()=>sdk('check',consumer),e=>String(e.stderr).includes('9.0.0'));
 writeFileSync(file,JSON.stringify(manifest));
 writeFileSync(join(consumer,'index.mjs'),'export default {');
 assert.throws(()=>sdk('check',consumer),e=>e.status!==0);
});
