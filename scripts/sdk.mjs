// Build an installable declaration package or scaffold an external extension.
// All steps are offline. The running host supplies the actual SDK modules.
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';

const read = file => readFileSync(file, 'utf8');
const json = value => JSON.stringify(value, null, 2) + '\n';
function write(file, value) {
 mkdirSync(dirname(file), {recursive:true});
 writeFileSync(file, value, {flag:'wx'});
}

function scaffold(root, dir, pkg) {
 const {version, devDependencies: dev} = pkg;
 const name = basename(dir);
 if (!/^[a-z][a-z0-9-]{1,48}$/.test(name)) throw Error('Use a lowercase kebab-case folder name such as team-portal');
 if (existsSync(dir)) throw Error('Choose a new folder: '+dir);
 const range = '~' + version;
 pack(root, join(dir,'vendor'),pkg);
 write(join(dir,'extension.json'), json({name, version:'1.0.0', description:'Team portal', herald:range, requiresSdk:['team.tasks','chat.shared','i18n']}));
 write(join(dir,'package.json'), json({name, private:true, type:'module', engines:pkg.engines, packageManager:pkg.packageManager, devDependencies:{
  '@herald/sdk':'file:./vendor/herald-sdk-'+version+'.tgz',
  '@types/node':dev['@types/node'], '@types/react':dev['@types/react'], typescript:dev.typescript,
 }}));
 write(join(dir,'tsconfig.json'), json({compilerOptions:{
  strict:true, target:'ES2022', module:'ESNext', moduleResolution:'Bundler', jsx:'react-jsx',
  noEmit:true, skipLibCheck:true, allowImportingTsExtensions:true,
 }, include:['index.ts','web/**/*.tsx']}));
 write(join(dir,'index.ts'), `import {defineExtension, defineService, readableSpaces, requireRole, teamTasks, webChat, type Actor} from '@herald/sdk';

function summary(actor: Actor) {
 return {spaces: readableSpaces(actor).length};
}

export default defineExtension({
 name: '${name}',
 services: {summary: defineService('1.0.0', {summary})},
 stateForActor: summary,
 routes(app) {
  app.get('/api/${name}/summary', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member', 'guest']);
   return summary(actor);
  });
  // Resolve the actor from this request. Never cache a member's view across requests.
  app.get('/api/${name}/workspace', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member']);
   const {threads, sharedSpaces} = webChat.listThreads(actor);
   return {
    sharedSpaces,
    conversations: threads.filter(t => t.shared).map(t => ({id:t.id, title:t.title, spaceId:t.spaceId})),
    active: teamTasks.list(actor, {filter:'active'}).tasks,
   };
  });
 },
});
`);
 write(join(dir,'web/index.tsx'), `import {Card, defineWebExtension, orgLabel, useExtensionState, useExtensionText, extensionText} from '@herald/sdk/web';

function Portal() {
 const data = useExtensionState<{spaces: number}>('${name}');
 const tr = useExtensionText('${name}');
 return <Card title={orgLabel()}>{tr('spaces', {count:data?.spaces ?? 0})}</Card>;
}

export default defineWebExtension({
 locales: {
  en: {title:'Team portal', spaces:'Visible spaces: {count}'},
  'zh-CN': {title:'团队门户', spaces:'可访问的工作空间：{count}'},
 },
 pages: [{id: '${name}', get label(){return extensionText('${name}','title');}, component: Portal}],
});
`);
 console.log('Created', dir);
 const shell = "'" + dir.replaceAll("'", "'\\''") + "'";
 console.log('From the host checkout:');
 console.log('  node scripts/sdk.mjs check ' + shell);
 console.log('  export HERALD_EXTENSIONS=' + shell);
 console.log('  pnpm exec vite build && pnpm start');
 console.log('For standalone editor types, install the local archive in the extension directory with pnpm install.');
}

function emit(root, args) {
 execFileSync(join(root,'node_modules/.bin/tsc'), args, {cwd:root,stdio:'inherit'});
}

async function check(root, dir, kind) {
 const {heraldRange, satisfies} = await import(pathToFileURL(join(root,'core/version.ts')).href);
 const {serverEntry, webEntry, validChannelId} = await import(pathToFileURL(join(root,'core/extension-paths.ts')).href);
 const file = kind + '.json';
 const manifest=JSON.parse(read(join(dir,file)));
 if (manifest.name!==basename(dir) || !manifest.description || !manifest.version || satisfies(manifest.version,'*')!==true) {
  throw Error('Check '+file+' name, description and version');
 }
 if (kind === 'channel' && !validChannelId(manifest.name)) throw Error('Invalid or reserved channel name');
 const compatible = heraldRange(manifest);
 if (!compatible.ok) throw Error(compatible.error);
 if (compatible.warn) console.warn(compatible.warn);
 const server = kind === 'extension' ? serverEntry(dir) : join(dir,kind+'.ts');
 if (server && !existsSync(server)) throw Error('Missing entry: '+basename(server));
 if (!server) throw Error('Missing server entry (index.ts, index.mjs, index.js)');
 // Node --check may parse a .ts entry as JavaScript outside a package scope.
 // Check TS entries with the compiler below, enforcing native type stripping.
 if (kind === 'harness') {
  for (const name of ['driver.mjs','run.mjs','login.mjs']) {
   const source = join(dir,name);
   if (existsSync(source)) execFileSync(process.execPath, ['--check',source], {stdio:'inherit'});
  }
 }
 if (!server.endsWith('.ts')) execFileSync(process.execPath, ['--check',server], {stdio:'inherit'});
 const web = webEntry(dir);
 const entries = [server,web].filter(file => file && /\.tsx?$/.test(file));
 if (web && /\.(jsx?|mjs)$/.test(web)) {
  const {transformWithOxc} = await import(pathToFileURL(createRequire(join(root,'package.json')).resolve('vite')).href);
  await transformWithOxc(read(web), web, {lang:'jsx'});
 }
 const tmp=mkdtempSync(join(tmpdir(),'herald-check-'));
 try {
  const paths = {
   '@herald/sdk':[join(root,'core/sdk.ts')], '#herald/sdk':[join(root,'core/sdk.ts')],
   '@herald/sdk/driver':[join(root,'core/sdk-base.ts')],
   '@herald/sdk/web':[join(root,'web/sdk.ts')], '@herald/web-sdk':[join(root,'web/sdk.ts')],
   'react':[join(root,'node_modules/@types/react/index.d.ts')],
   'react/*':[join(root,'node_modules/@types/react/*')],
  };
  const config=join(tmp,'tsconfig.json');
  write(config,json({
   compilerOptions:{strict:true,skipLibCheck:true,noEmit:true,allowImportingTsExtensions:true,erasableSyntaxOnly:true,
    target:'ES2022',module:'ESNext',moduleResolution:'Bundler',jsx:'react-jsx',
    typeRoots:[join(root,'node_modules/@types')],types:['node','react'],paths},
   files:[...entries,join(root,'core/ambient.d.ts'),join(root,'web/virtual-plugins.d.ts')],
   include:[join(dir,'**/*.ts'),join(dir,'**/*.tsx')],exclude:[join(dir,'node_modules'),join(dir,'dist')],
  }));
  emit(root,['-p',config]);
  console.log('SDK check: OK');
 } finally { rmSync(tmp,{recursive:true,force:true}); }
}

function pack(root, dest, pkg) {
 const tmp=mkdtempSync(join(tmpdir(),'herald-types-'));
 const out=join(tmp,'types'), kit=join(tmp,'package');
 try {
  for (const cfg of ['tsconfig.json','tsconfig.web.json']) {
   emit(root,['-p',cfg,'--noEmit','false','--emitDeclarationOnly','--declaration','--rootDir',root,'--outDir',out]);
  }
  // Include the declaration closure, never implementation files or the deployment profile.
  const seen = new Set();
  function collect(file) {
   if (seen.has(file)) return;
   seen.add(file);
   if (!/^(core|web|channels|prompts)\//.test(file)) throw Error('Unexpected SDK type dependency: '+file);
   const src = existsSync(join(out,file)) ? join(out,file) : join(root,file);
   const text = read(src).replace(/(from\s+|import\(|import\s+)(['"])(\.\.?\/[^'"]+)\2/g, (_,keyword,quote,spec) => {
    const imported = spec.replace(/\.(ts|tsx)$/, '').replace(/\.mjs$/, '');
    const ext = spec.endsWith('.mjs') ? '.mts' : '.ts';
    const dep = relative(out, resolve(out,dirname(file),imported+'.d'+ext));
    collect(dep);
    return keyword + quote + imported + (ext === '.mts' ? '.mjs' : '.js') + quote;
   });
   write(join(kit,file),text);
  }
  collect('core/sdk.d.ts');
  collect('core/sdk-base.d.ts');
  collect('web/sdk.d.ts');
  const {dependencies:d,devDependencies:dev}=pkg;
  write(join(kit,'package.json'), json({
   name:'@herald/sdk',version:pkg.version,private:true,type:'module',license:pkg.license,engines:pkg.engines,
   exports:{'.':{types:'./core/sdk.d.ts'},'./driver':{types:'./core/sdk-base.d.ts'},'./web':{types:'./web/sdk.d.ts'}},
   dependencies:{fastify:d.fastify,zod:d.zod,'@types/node':dev['@types/node'],'@types/react':dev['@types/react']},
  }));
  mkdirSync(dest,{recursive:true});
  execFileSync('npm',['pack','--cache',join(tmp,'cache'),'--offline','--ignore-scripts','--silent','--pack-destination',dest],{cwd:kit,stdio:'inherit'});
 } finally { rmSync(tmp,{recursive:true,force:true}); }
}

export async function main(root) {
 const [command,arg] = process.argv.slice(2);
 const pkg = JSON.parse(read(join(root,'package.json')));
 try {
  if (command === 'features') {
   const {SDK_FEATURES} = await import(pathToFileURL(join(root,'core/version.ts')).href);
   console.log(JSON.stringify({version:pkg.version, features:SDK_FEATURES},null,2));
   return;
  }
  if (command === 'pack') return pack(root, resolve(arg || 'sdk-packages'),pkg);
  if (command === 'init' && arg) return scaffold(root,resolve(arg),pkg);
  if (['check','check-channel','check-harness'].includes(command) && arg) {
   const kind = command.split('-')[1] || 'extension';
   const {externalDirs} = await import(pathToFileURL(join(root,'core/extension-paths.ts')).href);
   const dirs = externalDirs(resolve(arg),kind+'.json');
   if (!dirs.length) throw Error('Expected a component directory or a parent containing '+kind+'.json manifests');
   let failed = 0;
   for (const dir of dirs) {
    try { await check(root,dir,kind); }
    catch (error) { failed++; console.error(basename(dir)+': '+error.message); }
   }
   if (failed) process.exitCode=1;
   return;
  }
  throw Error('Usage: node scripts/sdk.mjs init <new-directory> | check <directory> | check-channel <directory> | check-harness <directory> | features | pack [output-directory]');
 } catch (e) {
  console.error(e.message);
  process.exitCode=1;
 }
}
if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(fileURLToPath(new URL('../',import.meta.url)));
