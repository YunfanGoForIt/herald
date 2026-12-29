// Controlled self-management and self-deploy of the agent's own application code (owner_config action=self_code).
// Only an approved work task started by the owner may inspect, check, deploy, roll back or restart the service.
// Every deploy runs syntax/typecheck (and tests unless skipTests=true for doc/prompt-only edits) on a staged copy,
// saves a rollback backup under <data>/control/self-deploy-backups/, audits via event + owner DM, and restarts
// through a detached watchdog that restores the backup automatically if the service fails to come back active.
// Changes to sensitive core security/deploy files still require per-operation approval (requireApproval).
import {execFile, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
 chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
 realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {dirname, join, relative, resolve} from 'node:path';
import {promisify} from 'node:util';
import {event, now, root} from '../store.ts';
import {AGENT, OWNER, profile} from '../profile.mjs';
import {ownerApproved, ownerSpoke} from '../access/index.ts';
import {requireApproval} from '../access/approvals.ts';
import {sessionHome, workspaceOf} from '../container/files.ts';
import {enqueue} from '../conversation/collab.ts';
import {placeReply} from '../conversation/conversation.ts';
import {ownerInbox} from './desk.ts';
import {redact} from './ops.ts';

const exec = promisify(execFile);
const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});

const APP_ROOT = resolve('.');
const BACKUP_ROOT = join(root, 'control', 'self-deploy-backups');
const PENDING_NOTIFY = join(root, 'control', 'self-deploy-notify.json');
const MAX_FILES = 200;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_BACKUPS = 20;

const ALLOWED_PREFIXES = [
 'core/', 'channels/', 'harnesses/', 'extensions/', 'mcp/',
 'prompts/', 'config/', 'web/', 'docs/', 'deploy/', 'tests/',
];
const ALLOWED_TOP_FILES = new Set(['package.json', 'pnpm-lock.yaml', 'index.html', 'vite.config.ts']);
const SENSITIVE_PREFIXES = ['core/access/', 'deploy/'];
const SENSITIVE_FILES = new Set(['core/broker/self-code.ts', 'core/broker/install.ts', 'core/store.ts']);
const FORBIDDEN_SEGMENTS = new Set(['.git', '.env', 'secrets', 'node_modules']);

/** Validates a relative path inside the application tree. Throws 400/403 on violation; returns normalized posix path. */
export function validateSelfCodePath(rel: string): string {
 const norm = String(rel || '').replace(/\\/g, '/').trim();
 if (!norm || norm.includes('\0') || norm.startsWith('/')) throw fail(`非法目标路径：${rel}`);
 const parts = norm.split('/');
 if (parts.some(p => !p || p === '.' || p === '..')) throw fail(`非法目标路径：${rel}`);
 if (parts.some(p => FORBIDDEN_SEGMENTS.has(p) || p.startsWith('.env.'))) {
  throw fail(`禁止修改路径：${norm}`, 403);
 }
 const allowed = ALLOWED_TOP_FILES.has(norm) || ALLOWED_PREFIXES.some(p => norm.startsWith(p));
 if (!allowed) throw fail(`目标路径不在允许修改范围内：${norm}`, 403);
 return norm;
}

/** True when modifying this path changes security, storage, deploy, or self-management boundaries. */
export function isSensitiveCorePath(rel: string): boolean {
 const norm = String(rel || '').replace(/\\/g, '/').trim();
 return SENSITIVE_FILES.has(norm) || SENSITIVE_PREFIXES.some(p => norm.startsWith(p));
}

function resolveTaskInputPath(t: any, p: string): string {
 const raw = String(p || '').trim();
 if (!raw || raw.includes('\0')) throw fail(`无效源路径：${p}`);
 const ws = workspaceOf(t), sess = sessionHome(t);
 let base: string, sub: string;
 if (raw === '/workspace' || raw.startsWith('/workspace/')) {
  base = ws;
  sub = raw.slice('/workspace'.length).replace(/^\/+/, '');
 } else if (raw === '/session' || raw.startsWith('/session/')) {
  base = sess;
  sub = raw.slice('/session'.length).replace(/^\/+/, '');
 } else {
  base = ws;
  sub = raw;
 }
 if (!existsSync(base)) throw fail(`任务目录不存在：${base}`);
 const candidate = resolve(base, sub);
 if (!existsSync(candidate)) throw fail(`找不到源文件或目录：${raw}`);
 const realBase = realpathSync(base);
 const real = realpathSync(candidate);
 const rel = relative(realBase, real);
 if (rel.startsWith('..') || (sub && !rel)) throw fail(`源路径越界：${raw}`, 403);
 return real;
}

function walkNoSymlinks(dir: string, base = dir, out: string[] = []): string[] {
 for (const entry of readdirSync(dir, {withFileTypes: true})) {
  if (entry.name === '.git' || entry.name === 'node_modules') continue;
  const full = join(dir, entry.name);
  const lst = lstatSync(full);
  if (lst.isSymbolicLink()) throw fail(`不允许符号链接：${relative(base, full)}`, 400);
  if (lst.isDirectory()) walkNoSymlinks(full, base, out);
  else if (lst.isFile()) out.push(relative(base, full).replace(/\\/g, '/'));
 }
 return out.sort();
}

type Candidate = {rel: string, content: Buffer, sensitive: boolean};
function resolveCandidateFiles(t: any, b: any): Candidate[] {
 const items: {rel: string, abs: string}[] = [];
 if (Array.isArray(b.files) && b.files.length) {
  for (const f of b.files) {
   const rel = validateSelfCodePath(f?.rel);
   const abs = resolveTaskInputPath(t, f?.from);
   const lst = lstatSync(abs);
   if (lst.isSymbolicLink() || !lst.isFile()) throw fail(`不是普通文件：${f?.from}`);
   items.push({rel, abs});
  }
 } else if (b.path) {
  const dir = resolveTaskInputPath(t, b.path);
  if (!statSync(dir).isDirectory()) throw fail(`path 不是目录：${b.path}`);
  for (const relRaw of walkNoSymlinks(dir)) {
   const rel = validateSelfCodePath(relRaw);
   items.push({rel, abs: join(dir, relRaw)});
  }
 } else {
  throw fail('请提供 files（[{rel, from}]）或 path（含相对路径结构的目录）');
 }
 if (!items.length) throw fail('没有找到待部署文件');
 if (items.length > MAX_FILES) throw fail(`文件数超过上限（${items.length} > ${MAX_FILES}）`);
 const seen = new Set<string>();
 const out: Candidate[] = [];
 for (const it of items) {
  if (seen.has(it.rel)) throw fail(`重复的目标路径：${it.rel}`);
  seen.add(it.rel);
  const buf = readFileSync(it.abs);
  if (buf.length > MAX_BYTES) throw fail(`文件超过 2 MB 上限：${it.rel}`);
  out.push({rel: it.rel, content: buf, sensitive: isSensitiveCorePath(it.rel)});
 }
 return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function hashCandidates(cands: Candidate[]): string {
 const h = createHash('sha256');
 for (const c of cands) {
  h.update(c.rel);
  h.update('\0');
  h.update(c.content);
  h.update('\0');
 }
 return h.digest('hex');
}

async function buildDiff(cands: Candidate[], tmpDir: string): Promise<string> {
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

async function runChecks(cands: Candidate[], skipTests = false) {
 const stageBase = join(root, 'control', `self-check-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
 mkdirSync(stageBase, {recursive: true, mode: 0o700});
 const logs: string[] = [];
 let ok = true;
 try {
  // Syntax checks on every modified .ts/.mjs/.js file first.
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
  if (ok && !skipTests && !onlyDocs) {
   const modifiedTests = cands.filter(c => c.rel.startsWith('tests/') && c.rel.endsWith('.test.mjs')).map(c => c.rel);
   const testDir = join(stageApp, 'tests');
   const allTests = existsSync(testDir) ? readdirSync(testDir).filter(f => f.endsWith('.test.mjs')).map(f => join('tests', f)) : [];
   const chosen = modifiedTests.length ? modifiedTests : allTests;
   if (chosen.length) {
    try {
     const r = await exec(process.execPath, ['--test', ...chosen], {cwd: stageApp, timeout: 120000, maxBuffer: 4 * 1024 * 1024});
     logs.push(`tests (${chosen.length}): OK\n` + String(r.stdout || '').split('\n').slice(-10).join('\n'));
    } catch (e: any) {
     ok = false;
     logs.push(`tests (${chosen.length}) FAILED:\n` + String(e.stdout || e.stderr || e.message).slice(-4000));
    }
   }
  } else if (skipTests || onlyDocs) {
   logs.push('tests: skipped (doc/prompt only or skipTests=true)');
  }
  return {
   ok,
   files: cands.map(c => c.rel),
   sensitiveFiles: cands.filter(c => c.sensitive).map(c => c.rel),
   sha256: hashCandidates(cands),
   diff,
   checkOutput: redact(logs.join('\n')).slice(0, 8000),
  };
 } finally {
  rmSync(stageBase, {recursive: true, force: true});
 }
}

type BackupManifest = {
 id: string, created: string, taskId: string, note: string, sha256: string,
 files: {rel: string, existed: boolean}[], hasDist?: boolean, sourceOrigin?: any,
};

function listBackups() {
 if (!existsSync(BACKUP_ROOT)) return [];
 return readdirSync(BACKUP_ROOT, {withFileTypes: true})
  .filter(e => e.isDirectory())
  .map(e => {
   const mp = join(BACKUP_ROOT, e.name, 'manifest.json');
   if (!existsSync(mp)) return null;
   try {
    const m = JSON.parse(readFileSync(mp, 'utf8')) as BackupManifest;
    return {
     id: m.id || e.name,
     created: m.created,
     note: m.note || '',
     sha256: String(m.sha256 || '').slice(0, 16),
     files: (m.files || []).map(f => f.rel),
     autoRolledBack: existsSync(join(BACKUP_ROOT, e.name, 'auto-rolled-back')),
    };
   } catch { return null; }
  })
  .filter(Boolean)
  .sort((a: any, b: any) => String(b.created || b.id).localeCompare(String(a.created || a.id)));
}

function pruneBackups() {
 const list = listBackups();
 for (const old of list.slice(MAX_BACKUPS)) {
  rmSync(join(BACKUP_ROOT, (old as any).id), {recursive: true, force: true});
 }
}

function createBackup(t: any, cands: Candidate[], sha256: string, diff: string, note: string, sourceOrigin?: any): string {
 const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
 const id = `${stamp}-${t.id.slice(0, 6)}`;
 const dir = join(BACKUP_ROOT, id);
 mkdirSync(join(dir, 'files'), {recursive: true, mode: 0o700});
 const entries: {rel: string, existed: boolean}[] = [];
 for (const c of cands) {
  const cur = join(APP_ROOT, c.rel);
  const existed = existsSync(cur);
  entries.push({rel: c.rel, existed});
  if (existed) {
   const bk = join(dir, 'files', c.rel);
   mkdirSync(dirname(bk), {recursive: true});
   cpSync(cur, bk);
  }
 }
 let hasDist = false;
 const distDir = join(APP_ROOT, 'dist');
 if (touchesWeb(cands.map(c => c.rel)) && existsSync(distDir)) {
  cpSync(distDir, join(dir, 'dist'), {recursive: true});
  hasDist = true;
 }
 const manifest: BackupManifest = {
  id, created: now(), taskId: t.id, note: String(note || '').slice(0, 200), sha256, files: entries,
  ...(hasDist ? {hasDist: true} : {}), ...(sourceOrigin ? {sourceOrigin} : {}),
 };
 writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), {mode: 0o600});
 writeFileSync(join(dir, 'diff.patch'), diff, {mode: 0o600});
 pruneBackups();
 return id;
}

function restoreBackupFiles(backupDir: string, manifest: BackupManifest) {
 for (const f of manifest.files) {
  const target = join(APP_ROOT, validateSelfCodePath(f.rel));
  if (f.existed) {
   const src = join(backupDir, 'files', f.rel);
   if (!existsSync(src)) throw fail(`备份缺少文件：${f.rel}`, 500);
   mkdirSync(dirname(target), {recursive: true});
   cpSync(src, target);
  } else {
   rmSync(target, {force: true});
  }
 }
 const distBackup = join(backupDir, 'dist');
 if (manifest.hasDist && existsSync(distBackup)) {
  const distTarget = join(APP_ROOT, 'dist');
  rmSync(distTarget, {recursive: true, force: true});
  cpSync(distBackup, distTarget, {recursive: true});
 }
}

const touchesWeb = (rels: string[]) => rels.some(r => r.startsWith('web/') || r === 'index.html' || r === 'vite.config.ts');

function scheduleRestartWatchdog(backupDir?: string, manifest?: BackupManifest) {
 const unit = process.env.HERALD_SERVICE || 'herald';
 const restartCmd = profile.ops.restartCommand || `/bin/bash ${JSON.stringify(resolve('deploy', 'restart-safe.sh'))}`;
 const env = [
  `HERALD_DATA=${root}`,
  `HERALD_APP=${APP_ROOT}`,
  `HERALD_SERVICE=${unit}`,
 ].map(e => `--setenv=${e}`);
 let script = `sleep 4; ${restartCmd}`;
 if (backupDir && manifest) {
  const restoreParts = manifest.files.map(f => {
   const dst = JSON.stringify(join(APP_ROOT, f.rel));
   if (f.existed) {
    const src = JSON.stringify(join(backupDir, 'files', f.rel));
    return `mkdir -p $(dirname ${dst}) && cp -f ${src} ${dst}`;
   }
   return `rm -f ${dst}`;
  });
  if (manifest.hasDist) {
   const dSrc = JSON.stringify(join(backupDir, 'dist'));
   const dDst = JSON.stringify(join(APP_ROOT, 'dist'));
   restoreParts.push(`if [ -d ${dSrc} ]; then rm -rf ${dDst} && cp -a ${dSrc} ${dDst}; fi`);
  }
  const restoreLines = restoreParts.join('; ');
  const marker = JSON.stringify(join(backupDir, 'auto-rolled-back'));
  const healthUrl = JSON.stringify(process.env.HERALD_HEALTH_URL || 'http://127.0.0.1:18760/api/auth/status');
  script += `; ok=0; for i in 1 2 3 4 5; do sleep 2; if systemctl is-active --quiet ${JSON.stringify(unit)} && curl -fsS --max-time 5 ${healthUrl} >/dev/null 2>&1; then ok=1; break; fi; done; if [ "$ok" != "1" ]; then ${restoreLines}; echo "$(date -Is) auto-rolled-back" > ${marker}; systemctl restart ${JSON.stringify(unit)}; fi`;
 }
 const p = spawn('systemd-run', ['--no-block', '--collect', '--unit', `herald-self-restart-${Date.now()}`, ...env, '/bin/bash', '-c', script], {detached: true, stdio: 'ignore'});
 p.on('error', () => event('error', `自部署未能安排重启（systemd-run 失败），需手动重启 ${AGENT}`));
 p.unref();
}

export async function selfCodeAction(w: any, b: any) {
 const t = w.task;
 if (!(ownerSpoke(t) || ownerApproved(t)) || t.mode !== 'work' || !t.approved) {
  throw fail(`只有${OWNER}发起的已授权工作任务可以管理或部署自身代码`, 403);
 }
 if ((profile as any).selfDeploy === false) {
  throw fail('当前部署关闭了 selfDeploy', 403);
 }
 const op = String(b.op || 'status');

 if (op === 'status') {
  return {
   ok: true,
   selfDeploy: true,
   appRoot: APP_ROOT,
   backupRoot: BACKUP_ROOT,
   backups: listBackups(),
  };
 }

 if (op === 'restart') {
  scheduleRestartWatchdog();
  event('config', `${OWNER}发起的自身安全重启已安排`, t.space_id, t.id);
  return {ok: true, note: `${AGENT} 将在数秒后通过 restart-safe.sh 安全重启`};
 }

 if (op === 'rollback') {
  const backups = listBackups() as any[];
  const targetId = String(b.backupId || backups[0]?.id || '').trim();
  if (!targetId) throw fail('没有可回滚的备份', 404);
  if (targetId.includes('/') || targetId.includes('..')) throw fail('无效备份编号', 400);
  const backupDir = join(BACKUP_ROOT, targetId);
  const mp = join(backupDir, 'manifest.json');
  if (!existsSync(mp)) throw fail(`找不到备份：${targetId}`, 404);
  const manifest = JSON.parse(readFileSync(mp, 'utf8')) as BackupManifest;
  restoreBackupFiles(backupDir, manifest);
  const rels = manifest.files.map(f => f.rel);
  if (touchesWeb(rels) && !manifest.hasDist) {
   await exec('npm', ['run', 'build'], {cwd: APP_ROOT, timeout: 120000, maxBuffer: 4 * 1024 * 1024});
  }
  event('config', `已回滚自身代码到备份 ${targetId}：${rels.join('、')}`, t.space_id, t.id);
  enqueue(ownerInbox(), `已将 ${AGENT} 代码回滚到备份 ${targetId}（${rels.join('、')}），即将安全重启。`, {kind: 'notice', taskId: t.id});
  if (b.restart !== false) scheduleRestartWatchdog();
  return {ok: true, rolledBackTo: targetId, files: rels, restarting: b.restart !== false};
 }

 if (op === 'check') {
  const cands = resolveCandidateFiles(t, b);
  return runChecks(cands, b.skipTests === true);
 }

 if (op === 'deploy') {
  const cands = resolveCandidateFiles(t, b);
  const check = await runChecks(cands, b.skipTests === true);
  if (!check.ok) {
   throw fail(`自检未通过，未部署：\n${check.checkOutput}`, 400);
  }
  if (check.sensitiveFiles.length) {
   const summary = [
    `部署自身敏感核心代码（任务 ${t.id.slice(0, 8)}）：`,
    `涉及文件：${check.files.join('、')}`,
    `其中敏感文件：${check.sensitiveFiles.join('、')}`,
    `指纹：${check.sha256.slice(0, 16)}`,
    b.note ? `说明：${String(b.note).slice(0, 200)}` : '',
   ].filter(Boolean).join('\n');
   await requireApproval(t, 'self_code.deploy', check.sha256, summary, 15 * 60e3, {anyTask: true});
  }
  let sourceOrigin: any = null;
  try { sourceOrigin = JSON.parse(t.origin || '{}'); } catch {}
  const keepOrigin = sourceOrigin?.chatId && !sourceOrigin.isPrivate && b.notifySource !== false ? sourceOrigin : null;
  const backupId = createBackup(t, cands, check.sha256, check.diff, String(b.note || ''), keepOrigin);
  const backupDir = join(BACKUP_ROOT, backupId);
  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as BackupManifest;
  for (const c of cands) {
   const dst = join(APP_ROOT, c.rel);
   mkdirSync(dirname(dst), {recursive: true});
   writeFileSync(dst, c.content);
   try { chmodSync(dst, c.rel.endsWith('.sh') ? 0o755 : 0o644); } catch {}
  }
  if (touchesWeb(check.files)) {
   await exec('npm', ['run', 'build'], {cwd: APP_ROOT, timeout: 120000, maxBuffer: 4 * 1024 * 1024});
  }
  event('config', `已部署自身代码（备份 ${backupId}）：${check.files.join('、')}`, t.space_id, t.id);
  enqueue(
   ownerInbox(),
   `已部署 ${AGENT} 自身代码（备份 ${backupId}）：${check.files.join('、')}${b.note ? `\n说明：${String(b.note).slice(0, 200)}` : ''}\n${b.restart === false ? '未重启。' : '将在数秒后安全重启（健康检查未过会自动回滚）。'}回滚：owner_config action=self_code op=rollback backupId=${backupId}`,
   {kind: 'notice', taskId: t.id},
  );
  if (b.restart !== false) {
   if (keepOrigin) {
    mkdirSync(dirname(PENDING_NOTIFY), {recursive: true, mode: 0o700});
    writeFileSync(PENDING_NOTIFY, JSON.stringify({
     backupId, files: check.files, note: String(b.note || '').slice(0, 200),
     origin: keepOrigin, taskId: t.id, created: now(),
    }), {mode: 0o600});
   }
   scheduleRestartWatchdog(backupDir, manifest);
  }
  return {
   ok: true,
   backupId,
   files: check.files,
   sensitiveFiles: check.sensitiveFiles,
   sha256: check.sha256.slice(0, 16),
   checkOutput: check.checkOutput,
   restarting: b.restart !== false,
   note: '已更新线上代码（未自动推送 GitHub；如需同步仓库，请再用 git_remote / github 提交推送）。',
  };
 }

 throw fail('op 只能是 status / check / deploy / rollback / restart');
}

/** Flush any post-restart source-topic notification queued by op=deploy. */
export function flushSelfDeployNotices() {
 if (!existsSync(PENDING_NOTIFY)) return false;
 let p: any = null;
 try { p = JSON.parse(readFileSync(PENDING_NOTIFY, 'utf8')); } catch {}
 try { rmSync(PENDING_NOTIFY, {force: true}); } catch {}
 if (!p?.backupId) return false;
 if (p.created && Date.now() - Date.parse(p.created) > 15 * 60e3) return false;
 const rolledBack = existsSync(join(BACKUP_ROOT, String(p.backupId), 'auto-rolled-back'));
 if (rolledBack) {
  const to = ownerInbox();
  if (to) enqueue(to, `⚠️ 自部署 ${p.backupId} 重启健康检查未通过，已自动回滚。`, {kind: 'notice', taskId: p.taskId});
  event('error', `自部署 ${p.backupId} 重启后检测到已自动回滚`, null, p.taskId);
  return true;
 }
 if (p.origin?.chatId) {
  const label = p.note || (Array.isArray(p.files) ? p.files.join('、') : '');
  const placed = placeReply(p.origin, `已更新上线（备份 ${p.backupId}）：${label}。`);
  enqueue(placed.origin, placed.body, {kind: 'notice', taskId: p.taskId});
  event('config', `已向原话题发送自部署上线通知（${p.backupId}）`, null, p.taskId);
 }
 return true;
}
