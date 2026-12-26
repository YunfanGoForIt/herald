// Antigravity host driver (`agy -p --output-format stream-json` using the owner's Google OAuth login on the host).
// Keeps the OAuth token in <data>/control/agy-login (never enters the task container), exposes Herald's MCP tools
// (which execute inside the task container), parses agy 1.6 stream-json events, and posts /result or /failure.
import {execFile, spawn} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {AGENT, TZ, profileEnv, root, sessionSystem, systemFor} from '../../core/sdk-base.ts';
import {notes} from './notes.mjs';

const exec = promisify(execFile);

let raw = '';
if (process.env.HERALD_INPUT) {
 raw = readFileSync(process.env.HERALD_INPUT, 'utf8');
 rmSync(process.env.HERALD_INPUT, {force: true});
} else {
 for await (const chunk of process.stdin) raw += chunk;
}
const task = JSON.parse(raw);

const BROKER_RETRY_MS = 120000;
async function brokerFetch(url, opts) {
 const until = Date.now() + BROKER_RETRY_MS;
 for (let wait = 1000; ; wait = Math.min(wait * 2, 10000)) {
  try { return await fetch(url, opts); } catch (e) {
   if ((e?.cause?.code || e?.code) !== 'ECONNREFUSED' || Date.now() + wait > until) throw e;
   await new Promise(r => setTimeout(r, wait));
  }
 }
}
const call = async (path, body) => {
 const r = await brokerFetch(task.broker + path, {
  method: body ? 'POST' : 'GET',
  headers: {authorization: `Bearer ${task.token}`, ...(body ? {'content-type': 'application/json'} : {})},
  body: body ? JSON.stringify(body) : undefined,
 });
 const d = await r.json();
 if (!r.ok) throw new Error(d.error || '控制服务请求失败');
 return d;
};
const checkpoint = (kind, text) => call('/checkpoint', {executor: 'antigravity', kind, text}).catch(() => {});

const rootDir = root;
const appDir = process.env.HERALD_APP || join(import.meta.dirname, '..', '..');
const agyBin = join(rootDir, 'tools', 'antigravity', 'bin', 'agy');
const loginHome = join(rootDir, 'control', 'agy-login');
const srcCli = join(loginHome, '.gemini', 'antigravity-cli');
const sessionDir = task.home || task.sessionDir || join(rootDir, 'spaces', task.space, 'sessions', task.sessionKey || task.id);
const agyState = join(sessionDir, 'antigravity');
mkdirSync(agyState, {recursive: true});

// Per-run isolated HOME prevents concurrent tasks from overwriting each other's AGENTS.md / mcp_config.json (task.token).
const runHome = mkdtempSync('/dev/shm/herald-agy-run-');
const srcGem = join(loginHome, '.gemini');
const gem = join(runHome, '.gemini');
const runCli = join(gem, 'antigravity-cli');
for (const d of [runCli, join(gem, 'config')]) mkdirSync(d, {recursive: true, mode: 0o700});
const TOKEN_FILE = 'antigravity-oauth-token-unified';
let srcTokenMtime = 0;
// Copy the unified-session marker and config alongside the OAuth token: without `.gemini/antigravity-unified-session`,
// agy 1.6 ignores `antigravity-oauth-token-unified` during silent auth and falls back to interactive OAuth.
for (const rel of [
 'antigravity-unified-session',
 'config/config.json',
 'config/.migrated',
 `antigravity-cli/${TOKEN_FILE}`,
 'antigravity-cli/installation_id',
 'antigravity-cli/jetski_state.pbtxt',
]) {
 const src = join(srcGem, rel);
 if (!existsSync(src)) continue;
 copyFileSync(src, join(gem, rel));
 if (rel === `antigravity-cli/${TOKEN_FILE}`) srcTokenMtime = statSync(src).mtimeMs;
}
// Keep conversation history inside the task's own session dir so `--conversation` resume works across isolated runs.
const convStore = join(agyState, 'conversations');
mkdirSync(convStore, {recursive: true});
symlinkSync(convStore, join(runCli, 'conversations'));

const convFile = join(agyState, 'conversation.json');
const resume = existsSync(convFile);
const rules = `${systemFor(task)}\n\n${notes(task, {AGENT})}\n`;
const {system, update} = sessionSystem(rules, join(agyState, 'system.json'), !resume);
writeFileSync(join(gem, 'AGENTS.md'), system, {mode: 0o600});

// Every tool call that touches files/shell goes through Herald's MCP server (container-isolated).
const mcpConfig = {
 mcpServers: {
  herald: {
   command: process.execPath,
   args: [join(appDir, 'mcp', 'server.mjs')],
   env: {
    HERALD_MCP_CONFIG: JSON.stringify({broker: task.broker, token: task.token}),
    HERALD_PROFILE: profileEnv().HERALD_PROFILE || '',
   },
  },
 },
};
writeFileSync(join(gem, 'config', 'mcp_config.json'), JSON.stringify(mcpConfig, null, 1), {mode: 0o600});

const prompt = update ? `${task.prompt}\n\n${update}` : task.prompt;
const conv = resume ? JSON.parse(readFileSync(convFile, 'utf8')).id : null;
const model = task.model || 'gemini-helium-medium';
const modelHasEffort = /(?:-(?:none|low|medium|high|xhigh|max)|\((?:none|low|medium|high|xhigh|max)\))$/i.test(model);
const validEffort = !modelHasEffort && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(task.effort) ? task.effort : '';
// Omit SSH_CONNECTION/SSH_CLIENT so agy reads its file-based token. Set a D-Bus address when none exists:
// without DBUS_SESSION_BUS_ADDRESS, agy 1.6 skips its keyring→file fallback (composite_token_storage.go:176)
// and fails silent auth under systemd when no SSH login session is open.
const env = {
 PATH: '/usr/local/bin:/usr/bin:/bin',
 HOME: runHome,
 DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || 'unix:path=/nonexistent',
 TZ,
 NO_COLOR: '1',
};

let stderr = '', finalText = '', streamedText = '', conversation = conv, events = 0;
let curStepId = null, curStepText = '', curStepDone = false, lastDoneResponse = '', doneResponses = 0;
let interrupted = false;
let lastUsage = {};
const LEADING_SILENT = /^(?:[ \t]*(?:\[静默\]|【静默】|NO_REPLY)[ \t]*\r?\n)+/;
function stripLeadingSilent(s) {
 const m = s.match(LEADING_SILENT);
 if (!m) return s;
 const rest = s.slice(m[0].length).trim();
 return rest ? rest : s;
}
let activeChild = null;
process.on('SIGTERM', () => { interrupted = true; activeChild?.kill('SIGTERM'); });

const onEvent = e => {
 const id = e.conversation_id || e.init?.conversation_id || e.step_update?.conversation_id || e.result?.conversation_id;
 if (id) conversation = id;
 if (e.event === 'step_update' && e.step_update?.step_type === 'agent_response') {
  const s = e.step_update;
  const sid = s.step_id ?? s.id ?? null;
  if ((sid !== null && sid !== curStepId) || curStepDone) {
   curStepId = sid;
   curStepText = '';
   curStepDone = false;
  }
  if (typeof s.text_delta === 'string') {
   curStepText += s.text_delta;
   streamedText += s.text_delta;
  }
  if (s.state === 'DONE') {
   curStepDone = true;
   if (curStepText.trim()) {
    lastDoneResponse = curStepText.trim();
    doneResponses++;
   }
   if (s.usage) lastUsage = s.usage;
  }
  return;
 }
 if (e.event === 'step_update' && e.step_update?.step_type && e.step_update.step_type !== 'agent_response' && e.step_update.state === 'DONE') {
  const s = e.step_update;
  void checkpoint('tool/call', JSON.stringify({name: s.tool_name || s.step_type, arguments: s.args || s.input || {}}).slice(0, 4000));
  return;
 }
 if (e.event === 'result' && e.result) {
  if (typeof e.result.response === 'string') finalText = e.result.response;
  if (e.result.usage) lastUsage = e.result.usage;
  if (finalText.trim()) void checkpoint('assistant', finalText.slice(0, 24000));
  return;
 }
};

function runAgy(resumeId) {
 stderr = ''; finalText = ''; streamedText = ''; events = 0; lastUsage = {};
 curStepId = null; curStepText = ''; curStepDone = false; lastDoneResponse = ''; doneResponses = 0;
 let pending = '';
 const args = [
  '-p', prompt,
  '--model', model,
  ...(validEffort ? ['--effort', validEffort] : []),
  '--output-format', 'stream-json',
  '--no-server',
  '--sandbox',
  '--dangerously-skip-permissions',
  '--disable-slash-commands',
  ...(resumeId ? ['--conversation', resumeId] : []),
 ];
 const child = spawn(agyBin, args, {cwd: sessionDir, env, stdio: ['ignore', 'pipe', 'pipe']});
 activeChild = child;
 child.stdout.on('data', b => {
  pending += b.toString();
  let n;
  while ((n = pending.indexOf('\n')) >= 0) {
   const line = pending.slice(0, n);
   pending = pending.slice(n + 1);
   let e;
   try { e = JSON.parse(line); } catch { continue; }
   events++;
   onEvent(e);
  }
 });
 child.stderr.on('data', b => { stderr = (stderr + b.toString()).slice(-4000); });
 return new Promise(r => child.on('close', r));
}

try {
 let code = await runAgy(conv);
 // Auto-heal stale conversation IDs (e.g., created before per-session conversation persistence): retry once fresh.
 if (!interrupted && code !== 0 && conv && /conversation\s+"[^"]+"\s+not found/i.test(stderr)) {
  rmSync(convFile, {force: true});
  conversation = null;
  code = await runAgy(null);
 }
 if (conversation) writeFileSync(convFile, JSON.stringify({id: conversation}));
 // Sync back refreshed OAuth token if agy updated it during this run.
 const runTok = join(runCli, TOKEN_FILE);
 if (existsSync(runTok)) {
  const st = statSync(runTok);
  if (st.size > 20 && st.mtimeMs > srcTokenMtime) {
   try { copyFileSync(runTok, join(srcCli, TOKEN_FILE)); } catch {}
  }
 }
 if (!interrupted) {
  const picked = doneResponses > 1 && lastDoneResponse ? lastDoneResponse : (finalText || streamedText);
  const text = stripLeadingSilent(picked.trim()).trim();
  if (code !== 0 || !text) {
   const tail = stderr.split(task.token).join('[redacted]').slice(-1500) || '没有答复';
   throw new Error(`Antigravity 未完成本轮（退出码 ${code}，事件 ${events}）：${tail}`);
  }
  let schedule = null;
  if (task.container) {
   try {
    const {stdout} = await exec('docker', ['exec', task.container, 'cat', '/tmp/herald-schedule.json'], {timeout: 5000});
    schedule = stdout.trim() ? JSON.parse(stdout) : null;
   } catch {}
  }
  const usage = lastUsage.total_tokens ? {contextTokens: lastUsage.input_tokens || lastUsage.total_tokens, total: lastUsage} : {};
  await call('/result', {executor: 'antigravity', text, sessionId: conversation, schedule, usage});
 }
} catch (error) {
 if (!interrupted) {
  await call('/failure', {error: String(error.message)}).catch(() => {});
  process.exitCode = 1;
 }
} finally {
 rmSync(runHome, {recursive: true, force: true});
 if (task.container) {
  await exec('docker', ['stop', '--time', '5', task.container], {timeout: 15000}).catch(() => {});
 }
}
