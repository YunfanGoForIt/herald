import {t as tr} from '../../core/sdk.ts';
// Codex CLI: runs inside the task container (run.mjs); every model request goes through this harness's broker relay
// (/v1/responses, OpenAI Responses API), which adds the real key and records usage at list price, so no provider
// credential enters the container. The binary is a shared host tool (/opt/tools/codex).
//
// Entry point: the default export (the harness definition the core loads). The relay route is in brokerRoutes below:
// adjust the request (model, reminder, verbosity, web search), record a usage row, forward, settle from the reported
// usage; streamed answers pass through closeOpenItems so every output item is closed before response.completed.
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {clearHarnessDown, credential, db, defineHarness, event, keyRefused, monthKey, now, receiptReminder, root, setLimited} from '../../core/sdk.ts';
const NO_CHANNEL_PAUSE_MS = 6 * 3600e3;

let cachedCodexVersion: string | null | undefined;
function codexVersion(): string | null {
 if (cachedCodexVersion !== undefined) return cachedCodexVersion;
 cachedCodexVersion = null;
 for (const p of ['/opt/tools/codex/node_modules/@openai/codex/package.json', join(root, 'tools', 'codex', 'node_modules', '@openai', 'codex', 'package.json')]) {
  try {
   if (existsSync(p)) {
    const v = JSON.parse(readFileSync(p, 'utf8'))?.version;
    if (typeof v === 'string' && v) { cachedCodexVersion = v; break; }
   }
  } catch {}
 }
 return cachedCodexVersion;
}

/** Upstream request limit (30 min). */
const UPSTREAM_TIMEOUT_MS = 1800000;
/** Over this many input tokens the provider charges the long-context rate: input ×2, output ×1.5. */
const LONG_CONTEXT_TOKENS = 272000, LONG_INPUT_FACTOR = 2, LONG_OUTPUT_FACTOR = 1.5;

/** Usage row `id` settled at the configured prices from a Responses usage record (or marked unknown). */
function settle(config: any, id: string, u: any) {
 if (u && Number.isFinite(u.input_tokens)) {
  const cached = u.input_tokens_details?.cached_tokens || 0, written = u.input_tokens_details?.cache_write_tokens || 0;
  const long = u.input_tokens > LONG_CONTEXT_TOKENS, k = long ? LONG_INPUT_FACTOR : 1, ko = long ? LONG_OUTPUT_FACTOR : 1;
  const fresh = Math.max(0, u.input_tokens - cached - written);
  const cost = (fresh * (config.inputPrice || 0) * k + cached * (config.cachePrice || 0) * k + written * (config.cacheWritePrice || 0) * k
   + (u.output_tokens || 0) * (config.outputPrice || 0) * ko) / 1e6;
  db.prepare("UPDATE usage SET reserved=0,cost=?,input_tokens=?,output_tokens=?,cached_tokens=?,status='settled' WHERE id=?")
   .run(cost, u.input_tokens, u.output_tokens || 0, cached, id);
  clearHarnessDown('codex');
 } else db.prepare("UPDATE usage SET reserved=0,status='usage_unknown' WHERE id=?").run(id);
}
/** The request as the relay sends it on: configured model, receipt reminder, low verbosity, live web search. */
function adjustRequest(b: any, config: any, w: any) {
 b.model = config.model || b.model;
 {
  const r = receiptReminder(w.task);
  if (r && Array.isArray(b.input)) b.input.push({type: 'message', role: 'user', content: [{type: 'input_text', text: r}]});
 }
 // Short, direct answers regardless of Codex's own defaults.
 b.text = {...(b.text && typeof b.text === 'object' ? b.text : {}), verbosity: 'low'};
 // Codex does not know this model supports hosted web search, so the relay adds the tool (the gateway runs it).
 // Codex's default is cached-only search, which this gateway cannot serve: always offer live search instead.
 if (Array.isArray(b.tools)) {
  b.tools = b.tools.filter((x: any) => !String(x?.type || '').startsWith('web_search'));
  b.tools.push({type: 'web_search'});
 } else if (b.tools === undefined) b.tools = [{type: 'web_search'}];
}

/** What the connection bills in (ISO code; prices are in it). */
const DEFAULT_CURRENCY = 'USD';
const currencyOf = () => String(credential('private', 'codex')?.currency || DEFAULT_CURRENCY).toUpperCase();
// Rows written before usage had a currency were billed in the connection's.
db.prepare("UPDATE usage SET currency=? WHERE provider='codex' AND currency=''").run(currencyOf());

const harness = defineHarness({
 id: 'codex',
 label: 'Codex',
 get description() { return tr("Run Codex CLI in a task container. The host relays and meters model requests and keeps API keys outside the container.", "OpenAI 的 Codex CLI，在任务容器里运行；模型调用经控制服务中转计费，容器里没有模型密钥。"); },
 connection: {kind: 'codex', fields: [
  {key: 'endpoint', get label() { return tr("Endpoint (OpenAI Responses compatible)", "接口地址（OpenAI Responses 兼容）"); }, required: true},
  {key: 'apiKey', label: 'API Key', secret: true, required: true},
  {key: 'model', get label() { return tr("Model (leave blank for profile.models.defaults.codex)", "模型（留空用部署默认 profile.models.defaults.codex）"); }},
  {key: 'inputPrice', get label() { return tr("Input price per million tokens", "输入单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'outputPrice', get label() { return tr("Output price per million tokens", "输出单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'cachePrice', get label() { return tr("Cache read price per million tokens", "缓存命中单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'cacheWritePrice', get label() { return tr("Cache write price per million tokens", "缓存写入单价（每百万 token，按计价币种）"); }, type: 'number'},
  {key: 'currency', get label() { return tr("Currency (ISO code, default USD)", "计价币种（ISO 代码，默认 USD）"); }, placeholder: 'USD'},
 ]},
 mcpTransports: ['stdio', 'http'],
 launch: {where: 'container', runner: 'run.mjs'},
 ready: () => credential('private', 'codex')?.apiKey ? {ok: true} : {ok: false, reason: tr("Configure a Codex model connection first.", "没有配置 Codex 模型连接")},
 status: () => ({codexVersion: codexVersion()}),
 hasSession: home => existsSync(join(home, 'codex', 'sessions')),
 limitReset: err => /No available channel/i.test(String(err || '')) ? new Date(Date.now() + NO_CHANNEL_PAUSE_MS).toISOString() : null,
 relayed: true,
 relayRoutes: ['/v1/responses'],
 // Codex relay (OpenAI Responses API, streamed through): adds the real key and records usage at the model's list price.
 brokerRoutes(broker, {worker}) {
  broker.post('/v1/responses', {bodyLimit: 64 * 1024 * 1024}, async (req: any, reply) => {
   const w = worker(req);
   if (w.task.executor !== 'codex') return reply.code(403).send({error: tr("This harness cannot use the Codex endpoint.", "当前执行器不允许使用 Codex 接口")});
   const config = credential('private', 'codex');
   if (!config?.apiKey) return reply.code(409).send({error: tr("Missing Codex model configuration.", "缺少 Codex 模型配置")});
   const b = req.body || {};
   adjustRequest(b, config, w);
   const id = randomUUID();
   db.prepare('INSERT INTO usage(id,task_id,space_id,provider,month,reserved,status,created,currency) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, w.task_id, w.space_id, 'codex', monthKey(), 0, 'reserved', now(), currencyOf());
   const base = String(config.endpoint).replace(/\/+$/, ''), url = base.endsWith('/v1') ? `${base}/responses` : `${base}/v1/responses`;
   let upstream: Response;
   try {
    upstream = await fetch(url, {
     method: 'POST',
     headers: {'content-type': 'application/json', authorization: `Bearer ${config.apiKey}`, accept: req.headers.accept || '*/*'},
     body: JSON.stringify(b),
     redirect: 'error',
     signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
   } catch {
    db.prepare("UPDATE usage SET reserved=0,status='outcome_unknown' WHERE id=?").run(id);
    return reply.code(502).send({error: {message: tr("Could not connect to the model service.", "模型服务连接失败")}});
   }
   if (!upstream.ok || !upstream.body) {
    const text = await upstream.text();
    db.prepare("UPDATE usage SET reserved=0,status='rejected' WHERE id=?").run(id);
    if (upstream.status >= 500 && /No available channel/i.test(text)) {
     setLimited('codex', new Date(Date.now() + NO_CHANNEL_PAUSE_MS).toISOString());
    }
    keyRefused('codex', upstream.status, text, w.space_id, w.task_id);
    event('error', tr("Codex returned HTTP {status}: {second}", "Codex 模型服务返回 {status}：{second}", {status: upstream.status, second: text.slice(0, 200)}), w.space_id, w.task_id);
    return reply.code(upstream.status).header('content-type', upstream.headers.get('content-type') || 'application/json').send(text);
   }
   const ctype = upstream.headers.get('content-type') || '';
   if (!ctype.includes('event-stream')) {
    const text = await upstream.text();
    try { settle(config, id, JSON.parse(text).usage); } catch { settle(config, id, null); }
    return reply.header('content-type', ctype || 'application/json').send(text);
   }
   // Stream through event by event, taking the usage from the final response.completed. Some gateway channels stream only
   // added / delta / completed and never response.output_item.done, which is what Codex builds its turn from: every turn
   // ended empty ("no last agent message"). Any output item the stream did not close is closed here from
   // response.completed before that event is passed on.
   const {Readable, Transform} = await import('node:stream');
   const {StringDecoder} = await import('node:string_decoder');
   const dec = new StringDecoder('utf8');
   const node = Readable.fromWeb(upstream.body as any);
   let buf = '', usage: any = null;
   const closed = new Set<number>();
   /** One SSE event as passed on: with output_item.done events for unclosed items before a final response event. */
   const closeOpenItems = (ev: string) => {
    const data = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
    let j: any;
    try { j = JSON.parse(data); } catch { return ev; }
    if (j.type === 'response.output_item.done') closed.add(Number(j.output_index));
    if (j.type !== 'response.completed' && j.type !== 'response.incomplete') return ev;
    usage = j.response?.usage || usage;
    let pre = '';
    const output = Array.isArray(j.response?.output) ? j.response.output : [];
    output.forEach((item: any, i: number) => {
     if (closed.has(i)) return;
     closed.add(i);
     pre += `event: response.output_item.done\ndata: ${JSON.stringify({type: 'response.output_item.done', output_index: i, item})}\n\n`;
    });
    return pre + ev;
   };
   const sse = new Transform({
    transform(c: Buffer, _e, cb) {
     buf += dec.write(c).replace(/\r\n/g, '\n');
     let out = '', i;
     while ((i = buf.indexOf('\n\n')) >= 0) {
      out += closeOpenItems(buf.slice(0, i + 2));
      buf = buf.slice(i + 2);
     }
     cb(null, out);
    },
    flush(cb) {
     buf += dec.end();
     cb(null, buf ? closeOpenItems(buf) : '');
    },
   });
   node.on('error', (e: any) => {
    db.prepare("UPDATE usage SET reserved=0,status='outcome_unknown' WHERE id=?").run(id);
    sse.destroy(e);
   });
   sse.on('end', () => settle(config, id, usage));
   node.pipe(sse);
   return reply.header('content-type', ctype).header('cache-control', 'no-cache').send(sse);
  });
 },
});
export default harness;
