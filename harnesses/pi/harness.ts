// Pi Coding Agent harness: runs inside the task container (run.mjs) in `pi --mode rpc` or `pi --mode json`.
// Delegates /v1/pi/* to the universal Model Relay Engine via SDK.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '../../core/sdk.ts';

const configOf = () => sdk.credential('private', 'pi');

const harness = sdk.defineHarness({
 id: 'pi',
 label: 'Pi',
 description: 'Pi Coding Agent CLI，在任务容器里运行（支持 rpc 与 json 模式）；模型调用经控制服务中转计费。',
 connection: {
  kind: 'pi',
  fields: [
   {key: 'endpoint', label: '接口地址（OpenAI / Anthropic 兼容）', required: true, placeholder: 'https://api.openai.com/v1'},
   {key: 'apiKey', label: 'API Key', secret: true, required: true},
   {key: 'fallbackKeys', label: '备用 API Key（逗号或换行分隔，额度用尽后自动切换）', secret: true},
   {key: 'provider', label: '协议类型（openai 或 anthropic，默认 openai）', placeholder: 'openai'},
   {key: 'model', label: '模型', required: true},
   {key: 'mode', label: '运行模式（rpc 或 json，默认 rpc）', placeholder: 'rpc'},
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
  return {
   provider: cfg?.provider === 'anthropic' ? 'anthropic' : 'openai',
   piMode: cfg?.mode === 'json' ? 'json' : 'rpc',
   model: cfg?.model || '',
  };
 },
 ready: () => {
  const cfg = configOf();
  if (!cfg?.apiKey) return {ok: false, reason: '没有配置 Pi 模型连接'};
  if (!cfg?.endpoint) return {ok: false, reason: '没有配置 Pi 接口地址'};
  if (!cfg?.model?.trim()) return {ok: false, reason: '没有配置 Pi 模型名称'};
  return {ok: true};
 },
 hasSession: home => existsSync(join(home, 'pi', 'session.json')),
 relayed: true,
 relayRoutes: ['/v1/pi/'],
 brokerRoutes(broker, ctx) {
  const factory = (sdk as any).createModelRelay;
  if (typeof factory !== 'function') {
   broker.post('/v1/pi/*', async (_req, reply) => reply.code(503).send({error: '控制服务尚未挂载统一模型中转引擎 createModelRelay'}));
   return;
  }
  factory({
   id: 'pi',
   label: 'Pi',
   db: sdk.db,
   getConfig: configOf,
   monthKey: sdk.monthKey,
   now: sdk.now,
   clearHarnessDown: sdk.clearHarnessDown,
   keyRefused: sdk.keyRefused,
   event: sdk.event,
   getSetting: sdk.getSetting,
   setSetting: sdk.setSetting,
  }).register(broker, '/v1/pi', ctx);
 },
});

export default harness;
