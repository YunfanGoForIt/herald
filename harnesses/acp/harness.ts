// Generic Agent Client Protocol (ACP) v1 harness: drives any ACP-compatible binary over stdio inside the
// task container (run.mjs). Delegates optional /v1/acp/* traffic to the universal Model Relay Engine via SDK.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '../../core/sdk.ts';

function parseArgs(raw: any): string[] {
 if (Array.isArray(raw)) return raw.map(String);
 const s = String(raw ?? '').trim();
 if (!s) return ['acp'];
 if (s.startsWith('[')) {
  try { const a = JSON.parse(s); if (Array.isArray(a)) return a.map(String); } catch {}
 }
 return s.split(/\s+/).filter(Boolean);
}

function parseEnv(raw: any): Record<string, string> {
 const obj = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
  ? raw
  : (() => { try { return JSON.parse(String(raw || '{}')); } catch { return {}; } })();
 if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
 return Object.fromEntries(Object.entries(obj).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && v != null).map(([k, v]) => [k, String(v)]));
}

const configOf = () => sdk.credential('private', 'acp');

const harness = sdk.defineHarness({
 id: 'acp',
 label: 'ACP',
 description: '通用 Agent Client Protocol (ACP) v1 执行器，可通过 stdio 驱动任意兼容 ACP 的智能体二进制。',
 connection: {
  kind: 'acp',
  fields: [
   {key: 'command', label: '智能体命令（可执行文件名或路径）', required: true, placeholder: 'my-acp-agent'},
   {key: 'args', label: '启动参数（JSON 数组或空格分隔，默认 ["acp"]）', placeholder: '["acp"]'},
   {key: 'endpoint', label: '可选模型接口地址（启用 /v1/acp/ 中转）', placeholder: 'https://api.openai.com/v1'},
   {key: 'apiKey', label: '可选模型 API Key', secret: true},
   {key: 'fallbackKeys', label: '备用 API Key（逗号或换行分隔，额度用尽后自动切换）', secret: true},
   {key: 'model', label: '可选模型名称'},
   {key: 'env', label: '非敏感环境变量（JSON 对象）', placeholder: '{"FOO":"bar"}'},
   {key: 'inputPrice', label: '输入单价（每百万 token，按计价币种）', type: 'number'},
   {key: 'outputPrice', label: '输出单价（每百万 token，按计价币种）', type: 'number'},
   {key: 'cachePrice', label: '缓存命中单价（每百万 token，按计价币种）', type: 'number'},
   {key: 'cacheWritePrice', label: '缓存写入单价（每百万 token，按计价币种）', type: 'number'},
   {key: 'currency', label: '计价币种（ISO 代码，默认 USD）', placeholder: 'USD'},
  ],
 },
 mcpTransports: ['stdio', 'http', 'sse'],
 launch: {where: 'container', runner: 'run.mjs'},
 model: () => configOf()?.model,
 input: () => {
  const cfg = configOf();
  return {command: String(cfg?.command || ''), args: parseArgs(cfg?.args), model: cfg?.model || '', env: parseEnv(cfg?.env), hasRelay: !!(cfg?.endpoint && cfg?.apiKey)};
 },
 ready: () => configOf()?.command ? {ok: true} : {ok: false, reason: '没有配置 ACP 执行器命令'},
 hasSession: home => existsSync(join(home, 'acp', 'session.json')),
 relayed: true,
 relayRoutes: ['/v1/acp/'],
 brokerRoutes(broker, ctx) {
  const factory = (sdk as any).createModelRelay;
  if (typeof factory !== 'function') {
   broker.post('/v1/acp/*', async (_req, reply) => reply.code(503).send({error: '控制服务尚未挂载统一模型中转引擎 createModelRelay'}));
   return;
  }
  factory({
   id: 'acp',
   label: 'ACP',
   db: sdk.db,
   getConfig: configOf,
   monthKey: sdk.monthKey,
   now: sdk.now,
   clearHarnessDown: sdk.clearHarnessDown,
   keyRefused: sdk.keyRefused,
   event: sdk.event,
   getSetting: sdk.getSetting,
   setSetting: sdk.setSetting,
  }).register(broker, '/v1/acp', ctx);
 },
});

export default harness;
