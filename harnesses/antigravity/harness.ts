import {t as tr} from '../../core/sdk.ts';
// Antigravity (Google's `agy` CLI, headless: `agy -p --output-format stream-json`): runs inside the task container
// (run.mjs). It authenticates with a Gemini API key (modelProvider "gemini"; Antigravity's FAQ does not support wrapping
// the CLI on a consumer Google login), and the key never enters the container: agy talks to this harness's broker relay
// (GOOGLE_GEMINI_BASE_URL → /gemini/…), which adds the real key and records usage.
// The binary is a shared host tool: /srv/herald/tools/antigravity/bin/agy → /opt/tools/antigravity/bin/agy.
//
// Entry point: the default export (the harness definition the core loads); the relay (GET/POST /gemini/*) is in brokerRoutes.
import {instanceShmDir, loginUnitArgs} from '../../core/sdk-base.ts';
import {existsSync, readFileSync, writeFileSync, mkdirSync, statSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {clearHarnessDown, credential, db, defineHarness, event, keyRefused, monthKey, now, profileEnv, requireRole, root} from '../../core/sdk.ts';

const exec = promisify(execFile);
const BIN = join(root, 'tools', 'antigravity', 'bin', 'agy');
const DRIVER = join(import.meta.dirname, 'driver.mjs');
const LOGIN_HOME = join(root, 'control', 'agy-login');
const STATUS_FILE = join(root, 'control', 'agy-login-status.json');
const DEFAULT_ENDPOINT = 'https://generativelanguage.googleapis.com';

const agyLoginState = () => {
 try { return JSON.parse(readFileSync(STATUS_FILE, 'utf8')); }
 catch { return {phase: 'not_started'}; }
};
let cachedAgyVersion: {mtime: number, value: string | null} | null = null;
let versionRefreshing = false;
const refreshAgyVersion = (mtime: number) => {
 if (versionRefreshing) return;
 versionRefreshing = true;
 exec(BIN, ['--version'], {timeout: 5000, encoding: 'utf8'})
  .then(r => { cachedAgyVersion = {mtime, value: String(r.stdout || '').trim() || null}; })
  .catch(() => { cachedAgyVersion = {mtime, value: null}; })
  .finally(() => { versionRefreshing = false; });
};
const agyVersion = () => {
 try {
  if (!existsSync(BIN)) { cachedAgyVersion = null; return null; }
  const mtime = statSync(BIN).mtimeMs;
  if (!cachedAgyVersion || cachedAgyVersion.mtime !== mtime) refreshAgyVersion(mtime);
  return cachedAgyVersion?.value ?? null;
 } catch { return null; }
};
agyVersion();
const agyStatus = () => {
 const login = agyLoginState();
 const agyInstalled = existsSync(BIN);
 const agyAuthenticated = login?.phase === 'authenticated';
 return {login, agyInstalled, agyVersion: agyVersion(), agyAuthenticated};
};
/** Upstream request limit (30 min). */
const UPSTREAM_TIMEOUT_MS = 1800000;

/** Usage row `id` settled at the configured prices from Gemini usageMetadata (or marked unknown). */
function settle(config: any, id: string, u: any) {
 if (u && Number.isFinite(u.promptTokenCount)) {
  const cached = u.cachedContentTokenCount || 0, output = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
  const cost = (Math.max(0, u.promptTokenCount - cached) * (config.inputPrice || 0) + cached * (config.cachePrice || 0) + output * (config.outputPrice || 0)) / 1e6;
  db.prepare("UPDATE usage SET reserved=0,cost=?,input_tokens=?,output_tokens=?,cached_tokens=?,status='settled' WHERE id=?")
   .run(cost, u.promptTokenCount, output, cached, id);
  clearHarnessDown('antigravity');
 } else db.prepare("UPDATE usage SET reserved=0,status='usage_unknown' WHERE id=?").run(id);
}

/** What the connection bills in (ISO code; prices are in it). */
const DEFAULT_CURRENCY = 'USD';
const currencyOf = () => String(credential('private', 'antigravity')?.currency || DEFAULT_CURRENCY).toUpperCase();
// Rows written before usage had a currency were billed in the connection's.
db.prepare("UPDATE usage SET currency=? WHERE provider='gemini' AND currency=''").run(currencyOf());

const harness = defineHarness({
 id: 'antigravity',
 label: 'Antigravity',
 get description() { return tr("Run Google Antigravity (agy) in a task container. The host relays Gemini requests and keeps the API key outside the container.", "Google Antigravity 的命令行（agy），在任务容器里运行；用 Gemini API Key，经控制服务中转，容器里没有密钥。"); },
 connection: {kind: 'antigravity', fields: [
  {key: 'apiKey', label: 'Gemini API Key（AI Studio）', secret: true, required: true},
  {key: 'model', get label() { return tr("Model (as listed by agy models)", "模型（agy models 列出的名字）"); }, placeholder: 'gemini-3-pro'},
  {key: 'endpoint', get label() { return tr("Endpoint", "接口地址"); }, placeholder: DEFAULT_ENDPOINT},
  {key: 'inputPrice', get label() { return tr("Input price per million tokens", "输入单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'outputPrice', get label() { return tr("Output price per million tokens", "输出单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'cachePrice', get label() { return tr("Cache read price per million tokens", "缓存命中单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'currency', get label() { return tr("Currency (ISO code, default USD)", "计价币种（ISO 代码，默认 USD）"); }, placeholder: 'USD'},
 ]},
 models: {
  perRole: true,
  defaults: {work: 'gemini-4-neon-medium', listen: 'gemini-helium-low', light: 'gemini-helium-medium', cli: 'gemini-helium-medium'},
  suggestions: ['gemini-helium-medium', 'gemini-helium-low', 'gemini-helium-high', 'gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-4-hydrogen-medium', 'claude-opus-5-5', 'claude-sonnet-5-5', 'gemini-pro-orchestrator'],
 },
 mcpTransports: ['stdio', 'http'],
 launch: {where: 'host', driver: DRIVER},
 driverMarker: 'antigravity/driver.mjs',
 ready() {
  if (!existsSync(BIN)) return {ok: false, reason: tr("agy is not installed on this server.", "服务器上还没有安装 agy")};
  if (credential('private', 'antigravity')?.apiKey) return {ok: true};
  if (agyStatus().agyAuthenticated) return {ok: true};
  return {ok: false, reason: tr("Configure a Gemini API key or sign in with Google.", "没有配置 Gemini API Key，也还没有登录 Google 账号")};
 },
 authFailed(err: string) {
  return /Authentication required|not logged into Antigravity|silent auth failed|not signed in|invalid_grant|accounts\.google\.com\/o\/oauth2\/auth/i.test(String(err || ''))
   ? tr("Google OAuth credentials have expired or are unavailable.", "Google OAuth 登录失效或未加载") : null;
 },
 limitReset(err: string) {
  if (/quota|rate.?limit|resource.?exhausted|429/i.test(String(err || ''))) {
   return new Date(Date.now() + 30 * 60e3).toISOString();
  }
  return null;
 },
 status: () => agyStatus(),
 connectors: {antigravity: {label: 'Antigravity', scenes: ['private'], status: () => {
  const x = agyStatus();
  const problem = !x.agyInstalled ? tr("agy is not installed on this server.", "服务器未安装 agy")
   : !x.agyAuthenticated ? (x.login?.phase === 'waiting_for_login' ? tr("Waiting for a sign-in code", "等待输入登录码") : tr("Sign in with Google", "未登录 Google 账号")) : '';
  return {
   configured: x.agyAuthenticated, enabled: true, required: false, status: problem ? 'needs_action' : 'ok',
   detail: problem || [tr("Signed in", "已登录"), x.agyVersion && `agy ${x.agyVersion}`].filter(Boolean).join(' · '),
  };
 }}},
 routes(app) {
  app.post('/api/execution/antigravity/login', async (req, reply) => {
   if (!requireRole(req, ['owner', 'admin'])) return reply.code(403).send({error: tr("Access denied.", "无权操作")});
   const s = agyStatus();
   if (s.login?.phase === 'waiting_for_login' || s.login?.phase === 'starting') return s.login;
   if (!s.agyInstalled) return reply.code(409).send({error: tr("Antigravity (agy) is not installed.", "Antigravity (agy) 尚未安装")});
   mkdirSync(LOGIN_HOME, {recursive: true, mode: 0o700});
   const proxyEnvs = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'AGY_HTTPS_PROXY']
    .filter(k => process.env[k]).map(k => `--setenv=${k}=${process.env[k]}`);
   await exec('systemd-run', [...loginUnitArgs('agy'), '--collect', '--property=UMask=0077', '--setenv=PATH=/usr/local/bin:/usr/bin:/bin',
    ...proxyEnvs, `--setenv=HERALD_PROFILE=${profileEnv().HERALD_PROFILE}`, '/usr/local/bin/node', join(import.meta.dirname, 'login.mjs')]);
   return {phase: 'starting'};
  });
  app.post('/api/execution/antigravity/login-code', async (req, reply) => {
   if (!requireRole(req, ['owner', 'admin'])) return reply.code(403).send({error: tr("Access denied.", "无权操作")});
   const p = z.object({code: z.string().trim().min(1).max(4096)}).parse(req.body);
   if (agyStatus().login?.phase !== 'waiting_for_login') return reply.code(409).send({error: tr("No Antigravity sign-in is pending.", "没有等待登录的 Antigravity 流程")});
   mkdirSync(instanceShmDir('agy-login'), {recursive: true, mode: 0o700});
   writeFileSync(join(instanceShmDir('agy-login'), 'code'), p.code, {mode: 0o600});
   return {ok: true};
  });
 },
 hasSession: home => existsSync(join(home, 'antigravity', 'conversation.json')),
 relayed: true,
 relayRoutes: ['/gemini/'],
 // Gemini API relay: every path under /gemini/ goes to the configured endpoint with the real key; usage is read from
 // usageMetadata (the last one in a stream).
 brokerRoutes(broker, {worker}) {
  const relay = async (req: any, reply: any) => {
   // The Gemini client sends its "API key" (here: this task's token) as x-goog-api-key or ?key=.
   const k = req.headers['x-goog-api-key'] || req.query?.key;
   if (k && !req.headers.authorization) req.headers.authorization = `Bearer ${k}`;
   const w = worker(req);
   if (w.task.executor !== 'antigravity') return reply.code(403).send({error: {message: tr("This harness cannot use the Gemini endpoint.", "当前执行器不允许使用 Gemini 接口")}});
   const config = credential('private', 'antigravity');
   if (!config?.apiKey) return reply.code(409).send({error: {message: tr("Missing Gemini configuration.", "缺少 Gemini 模型配置")}});
   // The client's ?key= (its task token) is dropped; the real key goes in the header.
   const rawPath = String(req.url).replace(/^\/gemini/, '').replace(/([?&])key=[^&]*&?/, '$1').replace(/[?&]$/, '');
   if (!rawPath.startsWith('/') || rawPath.includes('\0') || rawPath.includes('\\') || rawPath.includes('..') || /%(?:2e|5c)/i.test(rawPath)) {
    return reply.code(400).send({error: {message: tr("Invalid Gemini request path.", "非法 Gemini 请求路径")}});
   }
   let base: URL, target: URL;
   try {
    base = new URL(String(config.endpoint || DEFAULT_ENDPOINT));
    const baseHref = base.href.endsWith('/') ? base.href : base.href + '/';
    target = new URL(rawPath.replace(/^\/+/, ''), baseHref);
   } catch {
    return reply.code(400).send({error: {message: tr("Invalid Gemini endpoint.", "非法 Gemini 请求地址")}});
   }
   const basePath = base.pathname.endsWith('/') ? base.pathname : base.pathname + '/';
   if (target.origin !== base.origin || !target.pathname.startsWith(basePath)) {
    return reply.code(400).send({error: {message: tr("Gemini request path is outside the configured endpoint.", "Gemini 请求路径越界")}});
   }
   const path = target.pathname + target.search;
   const url = target.toString();
   const id = randomUUID();
   db.prepare('INSERT INTO usage(id,task_id,space_id,provider,month,reserved,status,created,currency) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, w.task_id, w.space_id, 'gemini', monthKey(), 0, 'reserved', now(), currencyOf());
   const abortCtl = new AbortController();
   const timeoutTimer = setTimeout(() => abortCtl.abort(new DOMException('Timeout', 'TimeoutError')), UPSTREAM_TIMEOUT_MS);
   timeoutTimer.unref?.();
   let finished = false;
   let closedEarly = false;
   let node: any = null;
   const settleUnknown = () => {
    if (!finished) {
     finished = true;
     db.prepare("UPDATE usage SET reserved=0,status='outcome_unknown' WHERE id=?").run(id);
    }
   };
   const onClose = () => {
    if (finished || reply?.raw?.writableEnded) return;
    closedEarly = true;
    abortCtl.abort();
    if (node && !node.destroyed) node.destroy();
    settleUnknown();
    cleanup();
   };
   const cleanup = () => {
    clearTimeout(timeoutTimer);
    if (reply?.raw && typeof reply.raw.off === 'function') reply.raw.off('close', onClose);
    else if (reply?.raw && typeof reply.raw.removeListener === 'function') reply.raw.removeListener('close', onClose);
   };
   if (reply?.raw && typeof reply.raw.on === 'function') reply.raw.on('close', onClose);
   let upstream: Response;
   try {
    upstream = await fetch(url, {
     method: req.method,
     headers: {'content-type': 'application/json', 'x-goog-api-key': config.apiKey, accept: req.headers.accept || '*/*'},
     body: req.method === 'GET' ? undefined : JSON.stringify(req.body ?? {}),
     redirect: 'error',
     signal: abortCtl.signal,
    });
   } catch {
    cleanup();
    settleUnknown();
    if (closedEarly || reply?.raw?.destroyed) return;
    return reply.code(502).send({error: {message: tr("Could not connect to the model service.", "模型服务连接失败")}});
   }
   if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    finished = true;
    cleanup();
    db.prepare("UPDATE usage SET reserved=0,status='rejected' WHERE id=?").run(id);
    keyRefused('antigravity', upstream.status, text, w.space_id, w.task_id);
    event('error', tr("Gemini returned HTTP {status}: {second}", "Gemini 模型服务返回 {status}：{second}", {status: upstream.status, second: text.slice(0, 200)}), w.space_id, w.task_id);
    return reply.code(upstream.status).header('content-type', upstream.headers.get('content-type') || 'application/json').send(text);
   }
   const ctype = upstream.headers.get('content-type') || '';
   if (!ctype.includes('event-stream') && !/alt=sse/.test(path)) {
    let text: string;
    try {
     text = await upstream.text();
    } catch {
     cleanup();
     settleUnknown();
     if (closedEarly || reply?.raw?.destroyed) return;
     return reply.code(502).send({error: {message: tr("The model response was interrupted.", "模型服务响应中断")}});
    }
    finished = true;
    cleanup();
    try { settle(config, id, JSON.parse(text).usageMetadata); } catch { settle(config, id, null); }
    return reply.header('content-type', ctype || 'application/json').send(text);
   }
   // Stream through; the last usageMetadata in the stream is the round's usage.
   const {Readable} = await import('node:stream');
   node = Readable.fromWeb(upstream.body as any);
   if (closedEarly) {
    node.destroy();
    cleanup();
    settleUnknown();
    return;
   }
   let pending = '', usage: any = null;
   node.on('data', (c: Buffer) => {
    pending += c.toString();
    let n;
    while ((n = pending.indexOf('\n')) >= 0) {
     const line = pending.slice(0, n);
     pending = pending.slice(n + 1);
     if (!line.startsWith('data:')) continue;
     try { const d = JSON.parse(line.slice(5)); if (d.usageMetadata) usage = d.usageMetadata; } catch {}
    }
   });
   node.on('end', () => {
    if (!finished) {
     finished = true;
     cleanup();
     settle(config, id, usage);
    }
   });
   node.on('error', () => {
    cleanup();
    settleUnknown();
   });
   node.on('close', () => {
    if (!finished) {
     cleanup();
     settleUnknown();
    }
   });
   return reply.header('content-type', ctype || 'text/event-stream').header('cache-control', 'no-cache').send(node);
  };
  for (const m of ['GET', 'POST'] as const) broker.route({method: m, url: '/gemini/*', bodyLimit: 64 * 1024 * 1024, handler: relay});
 },
});
export default harness;
