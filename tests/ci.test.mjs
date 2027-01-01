import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,globSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const cli = ['scripts/check.mjs','scripts/herald-neutral/scripts/check.mjs']
 .map(file=>resolve(import.meta.dirname,'..',file)).find(existsSync);
const {docsOnly,suites,group,scope}=await import(pathToFileURL(cli).href);

test('only a complete list of documentation paths takes the fast path',()=>{
 assert.ok(docsOnly(['site/build.mjs','docs/zh/modules.md','docs/CHANGELOG.md','docs/SECURITY.md','README.md']));
 for (const paths of [[],['core/old.ts','docs/new.md'],['skills/a/SKILL.md'],['prompts/README.md'],
  ['.github/workflows/ci.yml'],['image/package-lock.json'],['.nvmrc']]) assert.equal(docsOnly(paths),false);
});

test('each test is assigned once, including new nested suites',()=>{
 const assignments=suites();
 assert.deepEqual(Object.keys(assignments).sort(),['permissions','runtime','sdk']);
 const files=Object.values(assignments).flat();
 assert.equal(new Set(files).size,files.length);
 for (const file of globSync(['tests/*.test.mjs','{examples,extensions,harnesses,channels}/*/tests/*.test.mjs']))
  assert.ok(files.includes(file),file);
 assert.equal(group('tests/team-access.test.mjs'),'permissions');
 assert.equal(group('tests/http-client.test.mjs'),'sdk');
 assert.equal(group('extensions/sample/tests/new.test.mjs'),'runtime');
});

test('a failing group reports its location and does not suppress siblings',t=>{
 const dir=mkdtempSync(join(tmpdir(),'ci-reporter-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 mkdirSync(join(dir,'tests'));
 writeFileSync(join(dir,'tests/authority.test.mjs'),"import test from 'node:test';test('denied',()=>{throw Error('fixture')});");
 writeFileSync(join(dir,'tests/check.test.mjs'),"import test from 'node:test';test('other',()=>{});");
 const summary=join(dir,'summary.md');
 const run=(...args)=>spawnSync(process.execPath,[cli,...args],{
  cwd:dir,encoding:'utf8',env:{PATH:process.env.PATH,GITHUB_STEP_SUMMARY:summary,GITHUB_ACTIONS:'true'},
 });
 const result=run('permissions','runtime');
 assert.equal(result.status,1);
 const report=readFileSync(summary,'utf8');
 assert.match(report,/❌ permissions/);
 assert.match(report,/✅ runtime/);
 assert.match(result.stderr,/::error file=tests\/authority.test.mjs,line=1/);
 assert.equal(run('unknown').status,2);
 assert.equal(run('sdk').status,1);
});

test('CI keeps platform coverage and selects expensive checks from changed inputs',()=>{
 assert.equal(scope(['core/tasks/dispatch.ts']).worker,false);
 assert.equal(scope(['core/tasks/dispatch.ts']).docs_only,false);
 assert.equal(scope(['image/Dockerfile','docs/guide.md']).worker,true);
 assert.equal(scope(['scripts/check.mjs']).docs,true);
 assert.equal(scope(['site/package-lock.json']).dependencies,true);
 assert.equal(scope(['site/package-lock.json']).docs_only,true);
 assert.deepEqual(scope(undefined),{docs_only:false,docs:true,worker:true,dependencies:true});
});
