// OpenCode CLI harness: runs inside the task container (run.mjs) via either `opencode run --format json --auto`
// or `opencode acp` (ACP v1 over stdio). Delegates /v1/opencode/* to the universal Model Relay Engine via SDK.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '../../core/sdk.ts';

const configOf = () => sdk.credential('private', 'opencode');

const harness = sdk.defineHarness({
 id: 'opencode',
 label: 'OpenCode',
 description: 'OpenCode CLI，在任务容器里运行（支持 run JSON 流与 ACP 协议）；模型调用经控制服务中转计费。',
 connection: {
  kind: 'opencode',
  fields: [
   {key: 'endpoint', label: '接口地址（OpenAI 兼容）', required: true, placeholder: 'https://api.openai.com/v1'},
   {key: 'apiKey', label: 'API Key', secret: true, required: true},
   {key: 'fallbackKeys', label: '备用 API Key（逗号或换行分隔，额度用尽后自动切换）', secret: true},
   {key: 'model', label: '模型', required: true},
   {key: 'transport', label: '传输模式（run 或 acp，默认 run）', placeholder: 'run'},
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
  return {model: cfg?.model || '', transport: cfg?.transport === 'acp' ? 'acp' : 'run'};
 },
 ready: () => {
  const cfg = configOf();
  if (!cfg?.apiKey) return {ok: false, reason: '没有配置 OpenCode 模型连接'};
  if (!cfg?.endpoint) return {ok: false, reason: '没有配置 OpenCode 接口地址'};
  if (!cfg?.model?.trim()) return {ok: false, reason: '没有配置 OpenCode 模型名称'};
  return {ok: true};
 },
 hasSession: home => existsSync(join(home, 'opencode', 'session.json')),
 relayed: true,
 relayRoutes: ['/v1/opencode/'],
 brokerRoutes(broker, ctx) {
  const factory = (sdk as any).createModelRelay;
  if (typeof factory !== 'function') {
   broker.post('/v1/opencode/*', async (_req, reply) => reply.code(503).send({error: '控制服务尚未挂载统一模型中转引擎 createModelRelay'}));
   return;
  }
  factory({
   id: 'opencode',
   label: 'OpenCode',
   db: sdk.db,
   getConfig: configOf,
   monthKey: sdk.monthKey,
   now: sdk.now,
   clearHarnessDown: sdk.clearHarnessDown,
   keyRefused: sdk.keyRefused,
   event: sdk.event,
   getSetting: sdk.getSetting,
   setSetting: sdk.setSetting,
  }).register(broker, '/v1/opencode', ctx);
 },
});

export default harness;
