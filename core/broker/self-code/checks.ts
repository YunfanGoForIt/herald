// Staged syntax, typecheck, diff, and unmodified test verification for self-code deployments.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {dirname, join, relative} from 'node:path';
import {promisify} from 'node:util';
import {root} from '../../store.ts';
import {redact} from '../ops.ts';
import {APP_ROOT, hashCandidates, type Candidate} from './validate.ts';

const exec = promisify(execFile);

export async function buildDiff(cands: Candidate[], tmpDir: string): Promise<string> {
 const parts: string[] = [];
 for (const c of cands) {
  const oldPath = join(APP_ROOT, c.rel);
  const newPath = join(tmpDir, 'new-' + createHash('sha1').update(c.rel).digest('hex'));
  writeFileSync(newPath, c.content);
  try {
   if (!existsSync(oldPath)) {
    const preview = c.content.toString('utf8').split('\n').slice(0, 60).map(l => '+' + l).join('\n');
    parts.push(`--- /dev/null\n+++ b/${c.rel}\n${preview}`);
    continue;
   }
   const r = await exec('diff', ['-u', '--label', `a/${c.rel}`, '--label', `b/${c.rel}`, oldPath, newPath], {maxBuffer: 2 * 1024 * 1024})
    .catch((e: any) => ({stdout: String(e.stdout || ''), stderr: String(e.stderr || '')}));
   if (r.stdout.trim()) parts.push(r.stdout.trim());
  } finally {
   rmSync(newPath, {force: true});
  }
 }
 return redact(parts.join('\n\n')).slice(0, 30000);
}

export async function runChecks(cands: Candidate[], skipTests = false) {
 const stageBase = join(root, 'control', `self-check-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
 mkdirSync(stageBase, {recursive: true, mode: 0o700});
 const logs: string[] = [];
 let ok = true;
 try {
  for (const c of cands) {
   if (c.rel.endsWith('.ts')) {
    try { stripTypeScriptTypes(c.content.toString('utf8')); }
    catch (e: any) { ok = false; logs.push(`syntax ${c.rel}: ${String(e.message).split('\n')[0]}`); }
   } else if (/\.(mjs|js)$/.test(c.rel)) {
    const p = join(stageBase, 'syn-' + createHash('sha1').update(c.rel).digest('hex') + '.mjs');
    writeFileSync(p, c.content);
    try { await exec(process.execPath, ['--check', p], {timeout: 15000}); }
    catch (e: any) { ok = false; logs.push(`syntax ${c.rel}: ${String(e.stderr || e.message).slice(0, 500)}`); }
   }
  }
  const stageApp = join(stageBase, 'app');
  mkdirSync(stageApp, {recursive: true});
  cpSync(APP_ROOT, stageApp, {
   recursive: true,
   verbatimSymlinks: true,
   filter: src => {
    const r = relative(APP_ROOT, src).replace(/\\/g, '/');
    if (!r) return true;
    const top = r.split('/')[0];
    if (top === '.git' || top === 'node_modules' || top === 'dist') return false;
    return true;
   },
  });
  const nm = join(APP_ROOT, 'node_modules');
  if (existsSync(nm)) symlinkSync(nm, join(stageApp, 'node_modules'));
  for (const c of cands) {
   const dst = join(stageApp, c.rel);
   mkdirSync(dirname(dst), {recursive: true});
   writeFileSync(dst, c.content);
  }
  const diff = await buildDiff(cands, stageBase);
  if (ok && existsSync(join(stageApp, 'tsconfig.json'))) {
   try {
    await exec(join(APP_ROOT, 'node_modules', '.bin', 'tsc'), ['--noEmit'], {cwd: stageApp, timeout: 60000, maxBuffer: 4 * 1024 * 1024});
    logs.push('tsc: OK');
   } catch (e: any) {
    ok = false;
    logs.push('tsc FAILED:\n' + String(e.stdout || e.stderr || e.message).slice(0, 4000));
   }
  }
  const onlyDocs = cands.every(c => c.rel.startsWith('docs/') || c.rel.startsWith('prompts/') || c.rel.endsWith('.md'));
  const modifiedTests = cands.filter(c => c.rel.startsWith('tests/') && c.rel.endsWith('.test.mjs')).map(c => c.rel);
  if (ok && !skipTests && !onlyDocs) {
   const modifiedSet = new Set(modifiedTests);
   const testDir = join(stageApp, 'tests');
   const unmodifiedTests = existsSync(testDir)
    ? readdirSync(testDir).filter(f => f.endsWith('.test.mjs')).map(f => join('tests', f)).filter(f => !modifiedSet.has(f))
    : [];
   if (modifiedTests.length) {
    logs.push(`tests: NOT executed staged/modified test file(s) on host (${modifiedTests.join(', ')}); requires isolated container or manual verification`);
   }
   if (unmodifiedTests.length) {
    try {
     const r = await exec(process.execPath, ['--test', ...unmodifiedTests], {cwd: stageApp, timeout: 120000, maxBuffer: 4 * 1024 * 1024});
     logs.push(`tests (${unmodifiedTests.length} unmodified): OK\n` + String(r.stdout || '').split('\n').slice(-10).join('\n'));
    } catch (e: any) {
     ok = false;
     logs.push(`tests (${unmodifiedTests.length} unmodified) FAILED:\n` + String(e.stdout || e.stderr || e.message).slice(-4000));
    }
   }
  } else if (skipTests || onlyDocs) {
   logs.push('tests: skipped (doc/prompt only or skipTests=true)');
  }
  return {
   ok,
   files: cands.map(c => c.rel),
   sensitiveFiles: cands.filter(c => c.sensitive).map(c => c.rel),
   ...(modifiedTests.length ? {skippedTests: modifiedTests} : {}),
   sha256: hashCandidates(cands),
   diff,
   checkOutput: redact(logs.join('\n')).slice(0, 8000),
  };
 } finally {
  rmSync(stageBase, {recursive: true, force: true});
 }
}
