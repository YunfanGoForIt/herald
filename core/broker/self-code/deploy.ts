// Backups, rollback watchdog, deploy/rollback/restart actions, and post-restart notifications.
import {instance} from '../../instance.ts';
import {execFile, spawn} from 'node:child_process';
import {chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {promisify} from 'node:util';
import {event, now, root} from '../../store.ts';
import {AGENT, OWNER, profile, HERALD_PORT} from '../../profile.mjs';
import {ownerSpoke} from '../../access/index.ts';
import {requireApproval} from '../../access/approvals.ts';
import {enqueue} from '../../conversation/collab.ts';
import {placeReply} from '../../conversation/conversation.ts';
import {ownerInbox} from '../desk.ts';
import {runChecks} from './checks.ts';
import {
 APP_ROOT, BACKUP_ROOT, MAX_BACKUPS, PENDING_NOTIFY, fail, resolveCandidateFiles, touchesWeb,
 validateSelfCodePath, type Candidate,
} from './validate.ts';

const exec = promisify(execFile);

export type BackupManifest = {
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

/** Writes a structured rollback plan (never shell-interpolated filenames) for the detached restart watchdog. */
export function writeRollbackPlan(backupDir: string, manifest: BackupManifest, appRoot = APP_ROOT): string {
 const planPath = join(backupDir, 'rollback.json');
 const plan = {
  appRoot,
  backupDir,
  files: manifest.files.map(f => ({rel: validateSelfCodePath(f.rel), existed: !!f.existed})),
  hasDist: !!manifest.hasDist,
  marker: join(backupDir, 'auto-rolled-back'),
 };
 writeFileSync(planPath, JSON.stringify(plan, null, 2), {mode: 0o600});
 return planPath;
}

const ROLLBACK_NODE_SCRIPT = [
 "const fs=require('node:fs'),path=require('node:path');",
 "const plan=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));",
 "for(const f of plan.files){",
 " const dst=path.join(plan.appRoot,f.rel);",
 " if(f.existed){const src=path.join(plan.backupDir,'files',f.rel);fs.mkdirSync(path.dirname(dst),{recursive:true});fs.copyFileSync(src,dst);}",
 " else{fs.rmSync(dst,{force:true});}",
 "}",
 "if(plan.hasDist){const dSrc=path.join(plan.backupDir,'dist'),dDst=path.join(plan.appRoot,'dist');if(fs.existsSync(dSrc)){fs.rmSync(dDst,{recursive:true,force:true});fs.cpSync(dSrc,dDst,{recursive:true});}}",
 "fs.writeFileSync(plan.marker,new Date().toISOString()+' auto-rolled-back\\n',{mode:0o600});",
].join('');

function scheduleRestartWatchdog(backupDir?: string, manifest?: BackupManifest) {
 const unit = instance.service;
 const healthUrl = process.env.HERALD_HEALTH_URL || `http://127.0.0.1:${HERALD_PORT}/api/auth/status`;
 const restartCmd = profile.ops.restartCommand || '/bin/bash "$HERALD_APP/deploy/restart-safe.sh"';
 const env = [
  `HERALD_INSTANCE=${instance.tag}`,
  `HERALD_ETC_DIR=${instance.etcDir}`,
  `HERALD_DATA=${root}`,
  `HERALD_APP=${APP_ROOT}`,
  `HERALD_SERVICE=${unit}`,
  `HERALD_HEALTH_URL=${healthUrl}`,
  `HERALD_NODE=${process.execPath}`,
 ].map(e => `--setenv=${e}`);
 let script = `sleep 4; ${restartCmd}`;
 if (backupDir && manifest) {
  const planPath = writeRollbackPlan(backupDir, manifest);
  env.push(`--setenv=HERALD_ROLLBACK_PLAN=${planPath}`);
  script += '; ok=0; for i in 1 2 3 4 5; do sleep 2; if systemctl is-active --quiet "$HERALD_SERVICE" && curl -fsS --max-time 5 "$HERALD_HEALTH_URL" >/dev/null 2>&1; then ok=1; break; fi; done; if [ "$ok" != "1" ]; then "$HERALD_NODE" -e ' + `'${ROLLBACK_NODE_SCRIPT}'` + ' "$HERALD_ROLLBACK_PLAN"; systemctl restart "$HERALD_SERVICE"; fi';
 }
 const p = spawn('systemd-run', ['--no-block', '--collect', '--unit', `${instance.prefix}-self-restart-${Date.now()}`, ...env, '/bin/bash', '-c', script], {detached: true, stdio: 'ignore'});
 p.on('error', () => event('error', `自部署未能安排重启（systemd-run 失败），需手动重启 ${AGENT}`));
 p.unref();
}

export async function selfCodeAction(w: any, b: any) {
 const t = w.task;
 if (!ownerSpoke(t) || t.mode !== 'work' || !t.approved) {
  throw fail(`只有${OWNER}本人发起的已授权工作任务可以管理或部署自身代码`, 403);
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
