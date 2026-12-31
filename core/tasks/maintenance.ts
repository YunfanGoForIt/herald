import {t as tr} from '../i18n/server.ts';
// Background upkeep orchestrator: re-exports all decomposed maintenance modules.
// Modules: distill.ts (knowledge distillation & librarian), compact.ts (idle compaction),
// snapshot.ts (DB snapshots & file archives), upkeep.ts (sweeps, retention, rules, brief, watch).
import {expireApprovals} from '../access/approvals.ts';
import {event, getSetting, setSetting} from '../store.ts';
import {hasActiveWorkers, quiescent} from './scheduler.ts';
import {sweepRequests} from '../broker/desk.ts';
import {pruneTempDownloads} from '../api/artifacts.ts';
import {localTime} from '../profile.mjs';
import {distill, distillBacklog, librarian} from './distill.ts';
import {idleCompaction} from './compact.ts';
import {snapshot} from './snapshot.ts';
import {dailyBrief, diskWatch, runRetention, sweepAgyHomes, sweepGuestInbox, sweepSessionScratch, tidyRules, trimDepCaches, watchRules} from './upkeep.ts';

// Document saver supplied by the main process at startup (used for the morning brief and by broker tools).
export let saveDoc: (p: any, id?: string) => any;
export function useSaveDoc(fn: (p: any, id?: string) => any) { saveDoc = fn; }

export {distill, distillBacklog, librarian, idleCompaction, snapshot, sweepSessionScratch, sweepGuestInbox, sweepAgyHomes, runRetention};

// Runs every 30 s; a pass that takes longer (a snapshot, a slow spaceInit) is not started twice.
let maintaining = false;
export async function scheduledMaintenance() {
 if (maintaining) return;
 maintaining = true;
 try { await maintenancePass(); } finally { maintaining = false; }
}

async function maintenancePass() {
 diskWatch();
 try { watchRules(); } catch (e: any) { event('error', tr("Task health check failed: ", "任务巡检失败：") + String(e?.message).slice(0, 200)); }
 try { sweepRequests(); } catch (e: any) { event('error', tr("Could not process pending request reminders or expiry: ", "待批准请求的提醒/过期处理失败：") + String(e?.message).slice(0, 200)); }
 try { expireApprovals(); } catch (e: any) { event('error', tr("Could not expire operation approvals: ", "操作审批过期处理失败：") + String(e?.message).slice(0, 200)); }
 await distillBacklog().catch(e => event('error', tr("Could not process the knowledge backlog: ", "知识库补整理失败：") + String(e?.message).slice(0, 200)));
 await librarian().catch(e => event('error', tr("Library maintenance failed: ", "知识库维护失败：") + String(e?.message).slice(0, 200)));
 await idleCompaction().catch(e => event('error', tr("Could not schedule idle compaction: ", "闲时压缩调度失败：") + String(e?.message).slice(0, 200)));
 const stamp = localTime(new Date(), 16), day = stamp.slice(0, 10), time = stamp.slice(11);
 if (time >= getSetting('preferences').briefTime && getSetting('lastBrief') !== day) dailyBrief(day, saveDoc);
 if (time >= '03:00' && getSetting('lastSnapshot') !== day && !hasActiveWorkers()) {
  await quiescent(() => snapshot('daily-' + day));
  setSetting('lastSnapshot', day);
 }
 // The owner's standing rules (at most 120) are tidied once a day by the model.
 if (time >= '05:00' && getSetting('lastRuleTidy') !== day) {
  setSetting('lastRuleTidy', day);
  await tidyRules().catch(e => event('error', tr("Could not consolidate persistent rules: ", "长期规则整理失败：") + String(e?.message).slice(0, 200)));
 }
 // After the night's snapshot: scratch of sessions idle for two weeks, superseded generations after a day, and retention.
 if (time >= '04:00' && getSetting('lastSessionSweep') !== day) {
  setSetting('lastSessionSweep', day);
  await sweepSessionScratch().catch(e => event('error', tr("Session cleanup failed: ", "会话临时文件清理失败：") + String(e?.message).slice(0, 200)));
  await sweepGuestInbox().catch(e => event('error', tr("Guest inbox cleanup failed: ", "访客 inbox 临时文件清理失败：") + String(e?.message).slice(0, 200)));
  await sweepAgyHomes().catch(e => event('error', tr("Antigravity session cache cleanup failed: ", "Antigravity 会话缓存清理失败：") + String(e?.message).slice(0, 200)));
  try { pruneTempDownloads(); } catch (e: any) { event('error', tr("Temporary link cleanup failed: ", "过期临时下载链接清理失败：") + String(e?.message).slice(0, 200)); }
  await trimDepCaches().catch(e => event('error', tr("Dependency cache cleanup failed: ", "共享依赖缓存清理失败：") + String(e?.message).slice(0, 200)));
  await runRetention().catch(e => event('error', tr("Overnight retention cleanup failed: ", "夜间数据保留清理失败：") + String(e?.message).slice(0, 200)));
 }
}
