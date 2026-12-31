import {modules} from '../modules.ts';
import {localeForOrigin, t as tr, translate} from '../i18n/server.ts';
// Herald's extensions of itself (owner_config action=extension). Two kinds, by how much power the code gets:
// - Own tools (op=tool_save, owntools.ts): scripts that run in the calling task's container. No approval.
// - Server extensions (op=install): code inside the service process, every secret in reach. The owner approves the exact
//   files: only a task he started (ownerSpoke) or a request he approved (ownerApproved) may propose, the folder is staged, checked and fingerprinted, he answers in
//   his own chat (requireApproval; no task can approve it, desk.ts), and only files with that fingerprint are ever loaded
//   (core/extensions.ts checks at each start).
// To change an installed one: op=source copies the running version's files into the task's workspace.
// Before asking: op=api (the live SDK), op=check (the installer's checks), op=try (run in a sandbox, trial.ts).
// After approval it is loaded into the running service when it can be (no HTTP routes, a stop for its start), else the
// service restarts through the safe restart command (profile.ops.restartCommand). Versions are immutable folders; op=disable / enable / rollback switch
// between versions he already approved, op=remove forgets it (folders stay on disk).
// Rules checked here: index.ts + extension.json; .ts/.mjs/.js/.json/.md/.txt only, no symlinks, at most 200 files and
// 2 MB; imports only the SDK, node: builtins and its own files; no web/; not one of the repository's extensions.
import {instance} from '../instance.ts';
import {spawn} from 'node:child_process';
import {chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {dirname, join, relative, resolve} from 'node:path';
import {db, event, now, root} from '../store.ts';
import {AGENT, OWNER, profile} from '../profile.mjs';
import {EXTENSION_PROPOSE, ownerApproved, ownerSpoke} from '../access/index.ts';
import {requireApproval} from '../access/approvals.ts';
import {workspaceOf, writeFileIn} from '../container/files.ts';
import {enqueue} from '../conversation/collab.ts';
import {extensions, needsRestart, readExtension, swapExtension, toolNames} from '../extensions.ts';
import {INSTALL_ROOT, fingerprint, installedExtensions, saveInstalled, versionDir, walkFiles, type Version} from '../ext-store.ts';
import {ownTools, removeTool, saveTool} from './owntools.ts';
import {runTrial} from './trial.ts';
import {ownerInbox} from './desk.ts';
import {redact} from './ops.ts';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});
const APP_EXT = resolve('extensions');
const STAGE = join(root, 'extensions-staging');
const NAME = /^[a-z][a-z0-9-]{1,30}$/;
const FILE_TYPES = /\.(ts|mjs|js|json|md|txt)$/;
const MAX_FILES = 200, MAX_BYTES = 2 * 1024 * 1024, HISTORY = 10;

/** The folder the task means: /workspace/… (its container view) or a path inside its workspace on the host. Symlinks on
 *  the way are resolved first, so a link in the workspace can't point the server at its own files. */
function sourceDir(t: any, path: string) {
 const ws = workspaceOf(t), p = String(path || '').trim();
 const abs = p.startsWith('/workspace/') || p === '/workspace' ? join(ws, p.slice('/workspace'.length)) : resolve(ws, p);
 const missing = () => fail(tr("Folder not found under /workspace: {p}", "找不到这个文件夹：{p}（要在工作区 /workspace 里）", {p}));
 if (!p || !existsSync(abs)) throw missing();
 const real = realpathSync(abs), rel = relative(realpathSync(ws), real);
 if (!rel || rel.startsWith('..') || !statSync(real).isDirectory()) throw missing();
 return real;
}

// Imports a self-installed extension may use: the SDK, node builtins, its own files.
const IMPORT = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
const DYNAMIC_IMPORT = /(?:^|[^\w.$])import\s*\(\s*(?!['"][^'"\n]+['"]\s*\))/;
const FORBIDDEN_CODE = [
 [/\bprocess\s*\.\s*getBuiltinModule\b/, 'process.getBuiltinModule'],
 [/(?:^|[^\w.$])eval\s*\(/, 'eval('],
 [/\bnew\s+Function\s*\(/, 'new Function('],
] as const;
export function checkImports(file: string, text: string, dir: string) {
 if (DYNAMIC_IMPORT.test(text)) {
  throw fail(tr("{file} uses a computed import. Installed extensions may only import the SDK, Node built-ins and their own files via static paths.", "{file} 使用了非常量动态 import(：自装扩展只允许静态引用 SDK（../../core/sdk.ts）、node: 内置模块和自己目录里的文件", {file}));
 }
 for (const [re, label] of FORBIDDEN_CODE) {
  if (re.test(text)) throw fail(tr("{file} contains unsupported dynamic execution: {label}", "{file} 包含禁止的动态执行或绕过调用：{label}", {file, label}));
 }
 for (const m of text.matchAll(IMPORT)) {
  const spec = m[1] || m[2] || m[3];
  if (spec.startsWith('node:')) continue;
  if (['../../core/sdk.ts', '../../core/sdk-base.ts', '@herald/sdk', '#herald/sdk'].includes(spec)) continue;
  if (spec.startsWith('.') && !relative(dir, resolve(dirname(join(dir, file)), spec)).startsWith('..')) continue;
  throw fail(tr("{file} imports {spec}. Use the SDK, Node built-ins or files in the extension directory.", "{file} 引用了 {spec}：自装扩展只能用 SDK（../../core/sdk.ts）、node: 内置模块和自己目录里的文件", {file, spec}));
 }
}

/** Checks a folder and returns what the owner is asked to approve. */
function inspect(dir: string) {
 const files = walkFiles(dir);
 if (!files.includes('index.ts') || !files.includes('extension.json')) throw fail(tr("Include index.ts and extension.json.", "扩展需要 index.ts 和 extension.json"));
 if (files.length > MAX_FILES) throw fail(tr("Too many files ({length}, maximum {MAX_FILES}).", "文件太多（{length}，上限 {MAX_FILES}）", {length: files.length, MAX_FILES}));
 let bytes = 0;
 for (const f of files) {
  if (f.startsWith('web/') || f.startsWith('node_modules/')) throw fail(tr("Installed extensions cannot include {first}/. Build web components with the deployment. Use the SDK and Node built-ins as dependencies.", "自装扩展不能带 {first}/（看板组件要随部署构建；依赖只能用 SDK 和 node 内置模块）", {first: f.split('/')[0]}));
  if (!FILE_TYPES.test(f)) throw fail(tr("Unsupported file type: {f}. Use .ts, .mjs, .js, .json, .md or .txt.", "不允许的文件类型：{f}（只收 .ts .mjs .js .json .md .txt）", {f}));
  const buf = readFileSync(join(dir, f));
  bytes += buf.length;
  const text = buf.toString('utf8');
  if (f.endsWith('.ts')) { try { stripTypeScriptTypes(text); } catch (e: any) { throw fail(tr("Syntax error in {f}: {second}", "{f} 语法错误：{second}", {f, second: String(e.message).split('\n')[0]})); } }
  if (/\.(ts|mjs|js)$/.test(f)) checkImports(f, text, dir);
 }
 if (bytes > MAX_BYTES) throw fail(tr("Extension too large ({first} KB, maximum 2 MB).", "扩展太大（{first} KB，上限 2 MB）", {first: Math.round(bytes / 1024)}));
 let manifest: any;
 try { manifest = JSON.parse(readFileSync(join(dir, 'extension.json'), 'utf8')); } catch { throw fail(tr("Invalid JSON in extension.json.", "extension.json 不是合法 JSON")); }
 if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version || ''))) throw fail(tr("extension.json needs a version in x.y.z format.", "extension.json 要有 version（x.y.z）"));
 const index = readFileSync(join(dir, 'index.ts'), 'utf8');
 // All of the extension's code, not only index.ts, so helper files are in the summary too.
 const code = files.filter(f => /\.(ts|mjs|js)$/.test(f)).map(f => readFileSync(join(dir, f), 'utf8')).join('\n');
 // Literal addresses and host paths, so the approval says where, not only "network" (what is built at run time isn't seen).
 const uniq = (re: RegExp, g = 1) => [...new Set([...code.matchAll(re)].map(m => m[g]))];
 const hosts = [...uniq(/\b(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,}(?::\d+)?)/gi), ...uniq(/['"`/]((?:\d{1,3}\.){3}\d{1,3}(?::\d+)?)\b/g)].slice(0, 16);
 const paths = uniq(/['"`](\/(?:srv|etc|opt|root|home|var|run|tmp|proc|dev)\/[^'"`\s$]{0,80})/g).slice(0, 8);
 const secrets = [...new Set([...code.matchAll(/\bsecret\(\s*['"`]([a-z0-9-]+)/g)].map(m => m[1]))];
 // What the owner should look at: the reach of the code, read off its own text (a summary, not a guarantee).
 const names = (re: RegExp) => [...new Set([...index.matchAll(re)].map(m => m[1]))].slice(0, 12);
 const reach = [
  /\bcredential\(|saveCredential\(/.test(code) && tr("Read and write credentials", "读写任意凭据"),
  secrets.length && tr("Read credential {first}", "读凭据 {first}", {first: secrets.join('、')}),
  /\bdb\.(exec|prepare)\(/.test(code) && tr("Read and write the database", "直接读写数据库"),
  /\bfetch\(|node:https?|node:net/.test(code) && tr("Network access", "访问网络"),
  /node:(net|tls|dgram|dns|http2)\b|\bWebSocket\b/.test(code) && tr("Open network connections", "直接开网络连接"),
  /process\.env/.test(code) && tr("Read environment variables", "读环境变量"),
  /node:child_process/.test(code) && tr("Run external programs", "运行外部程序"),
  /node:fs/.test(code) && tr("Read and write files", "读写文件"),
  /\broutes\s*[:(]/.test(code) && tr("Register HTTP routes", "注册 HTTP 路由"),
  /\btaskCreate\(/.test(code) && tr("Create tasks", "创建任务"),
  /\benqueue\(/.test(code) && tr("Send messages", "发消息"),
 ].filter(Boolean) as string[];
 return {files, bytes, sha256: fingerprint(dir, files), manifest, hosts, paths, tools: names(/['"]?([a-z][a-z0-9_]{2,40})['"]?\s*:\s*\{\s*description/g), reach};
}

/** <data>/ext/core → the app's core, so an installed extension imports the SDK by the same relative path. */
function linkCore() {
 mkdirSync(INSTALL_ROOT, {recursive: true});
 const link = join(INSTALL_ROOT, 'core'), target = resolve('core');
 try { if (readlinkSync(link) === target) return; rmSync(link, {force: true}); } catch {}
 symlinkSync(target, link);
}

/** Restarts the service once this request has answered (restart-safe waits for work that would not survive it). */
function restartSoon() {
 // The default script runs through bash (no exec bit needed) and gets this service's data root, app and unit: a
 // transient systemd unit starts with PID 1's environment, not ours.
 const command = profile.ops.restartCommand || `/bin/bash ${JSON.stringify(resolve('deploy', 'restart-safe.sh'))}`;
 const env = [`HERALD_INSTANCE=${instance.tag}`, `HERALD_ETC_DIR=${instance.etcDir}`, `HERALD_DATA=${root}`, `HERALD_APP=${resolve('.')}`, `HERALD_SERVICE=${instance.service}`].map(e => `--setenv=${e}`);
 const p = spawn('systemd-run', ['--no-block', '--collect', '--unit', `${instance.prefix}-ext-restart-${Date.now()}`, ...env, '/bin/bash', '-c', `sleep 5; ${command}`], {detached: true, stdio: 'ignore'});
 p.on('error', () => event('error', tr("Extension installed, but systemd-run failed. Restart {AGENT} manually.", "扩展已装好，但没能安排重启（systemd-run 失败），需要手动重启 {AGENT}", {AGENT})));
 p.unref();
}

/** A private copy of the folder: what is checked, tried, approved and installed can't change under the task's hands. */
async function staged<T>(t: any, b: any, use: (dir: string, name: string, info: ReturnType<typeof inspect>) => Promise<T>): Promise<T> {
 const src = sourceDir(t, b.path), name = String(b.name || src.split('/').pop());
 if (!NAME.test(name)) throw fail(tr("Use 2–31 lowercase letters, digits and hyphens, starting with a letter.", "扩展名只能是小写字母、数字和连字符，2~31 个字符，字母开头"));
 if (existsSync(join(APP_EXT, name))) throw fail(tr("{name} is built in. Choose a different extension name.", "{name} 是仓库里的扩展，不能被自装扩展覆盖；换个名字", {name}), 409);
 const base = join(STAGE, `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`), dir = join(base, name);
 mkdirSync(base, {recursive: true});
 try {
  cpSync(src, dir, {recursive: true, verbatimSymlinks: true});
  const info = inspect(dir);
  if (info.manifest.name !== name) throw fail(tr("The name in extension.json ({first}) must match the folder name {name}.", "extension.json 的 name（{first}）要和文件夹名 {name} 一致", {first: info.manifest.name, name}));
  if (!info.manifest.description) throw fail(tr("extension.json needs a description.", "extension.json 要有 description"));
  return await use(dir, name, info);
 } finally { rmSync(base, {recursive: true, force: true}); }
}

/** Puts a version of `name` (null: none) into the running service, or restarts it when that isn't possible. */
async function apply(name: string, dir: string | null) {
 const next = dir ? await readExtension(dir) : null;
 const why = await swapExtension(name, next);
 if (why) { restartSoon(); return {hot: false, note: tr("{why}. Changes take effect when {AGENT} restarts after non-interruptible tasks finish.", "{why}，{AGENT} 几秒后安全重启后生效（会等不能中断的工作做完）", {why, AGENT})}; }
 return {hot: true, note: next ? tr("Active now. Run echo '{…}' | herald-tool <name> in this task. New tools appear in the next task.", "已经生效，不用重启。新工具这个任务里用 echo '{…}' | herald-tool <工具名> 调，下一个任务起出现在工具清单里") : tr("Disabled without a restart.", "已经停用，不用重启")};
}

// ---- op=api: the interfaces as they are in the running code
const DECL = (n: string) => new RegExp(`^export (?:async )?(?:function|const|interface|type|class|let) ${n}\\b`);
function apiList() {
 const sdk = readFileSync(resolve('core/sdk.ts'), 'utf8');
 const groups = [...sdk.matchAll(/^\/\/ ---- (.+)$|^export (?:type )?\{([^}]+)\}|^export (?:const|function|async function) (\w+)/gm)];
 const out: Record<string, string[]> = {};
 let g = tr("Other", "其他");
 for (const m of groups) {
  if (m[1]) g = m[1];
  else (out[g] ||= []).push(...(m[2] ? m[2].split(',').map(x => x.trim().split(/\s+as\s+/).pop()!).filter(Boolean) : [m[3]]));
 }
 return out;
}
function apiOf(name: string) {
 const known = new Set(Object.values(apiList()).flat());
 if (!known.has(name)) throw fail(tr("The SDK does not export {name}. Omit name to list all exports.", "SDK 没有导出 {name}；不带 name 看全部", {name}), 404);
 const files = (d: string): string[] => readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? files(join(d, e.name)) : /\.(ts|mjs)$/.test(e.name) ? [join(d, e.name)] : []);
 for (const f of files(resolve('core'))) {
  const lines = readFileSync(f, 'utf8').split('\n'), i = lines.findIndex(l => DECL(name).test(l));
  if (i < 0) continue;
  let from = i;
  while (from > 0 && i - from < 25 && /^(\/\/|\/\*\*| \*)/.test(lines[from - 1])) from--;
  // A type or interface whole; of a function only its signature.
  let to = i;
  if (/^export (interface|type)/.test(lines[i]) && !/[;}]\s*$/.test(lines[i])) while (to < lines.length - 1 && to - i < 140 && !/^\}/.test(lines[to])) to++;
  return {name, file: relative(resolve('.'), f), line: i + 1, declaration: lines.slice(from, to + 1).join('\n').slice(0, 14000)};
 }
 throw fail(tr("Could not find the declaration of {name}.", "没找到 {name} 的声明", {name}), 404);
}

/** op=source: the files of an installed version, copied into the task's workspace to be changed. */
function sourceTo(t: any, list: ReturnType<typeof installedExtensions>, b: any) {
 const name = String(b.name || ''), x = list[name];
 if (!x) throw fail(tr("{name} is not an installed extension. Installed: {second}", "{name} 不是自装扩展（已装的：{second}）", {name, second: Object.keys(list).join('、') || tr('None','无')}), 404);
 const v = b.version ? [x, ...(x.history || [])].find(h => h.version === String(b.version) || h.sha256.startsWith(String(b.version))) : x;
 if (!v) throw fail(tr("Version not found. Available: {first}", "没有这个版本；有：{first}", {first: [x, ...(x.history || [])].map(h => `${h.version}（${h.sha256.slice(0, 8)}）`).join('、')}), 404);
 const dir = versionDir(name, v), ws = workspaceOf(t), rel = join('extensions', name);
 if (existsSync(join(ws, rel))) throw fail(tr("/workspace/{rel} already exists. Check for unfinished changes and rename it before retrieving a fresh copy.", "/workspace/{rel} 已经存在，可能是没装完的修改：先看它，要重新拿就先把它改名", {rel}), 409);
 if (fingerprint(dir) !== v.sha256) throw fail(tr("These files differ from the approved version and cannot be reused.", "这个版本的文件和批准时的指纹不一致，不能拿来改"), 409);
 const files = walkFiles(dir);
 for (const f of files) writeFileIn(ws, join(rel, f), readFileSync(join(dir, f)));
 return {ok: true, name, version: v.version, path: `/workspace/${rel}`, files, note: tr("Increment version in extension.json after editing, then run check, try and install.", "改完提高 extension.json 的 version，再 check、try、install")};
}

const OPS = 'list / source / api / check / try / install / enable / disable / rollback / remove / logs / tool_save / tool_list / tool_remove';
export async function extensionAction(w: any, b: any) {
 const t = w.task, op = String(b.op || 'list');
 // policy.ts says the same; kept here so no other route to this function can widen it.
 if (!ownerSpoke(t) && !(ownerApproved(t) && EXTENSION_PROPOSE.includes(op))) throw fail(tr("Only tasks initiated by the owner can manage extensions.", "只有本人自己发起的任务能管理扩展"), 403);
 const notify = (m: string) => { enqueue(ownerInbox(), m, {kind: 'notice', taskId: t.id}); };
 if (op === 'tool_list') return {tools: ownTools(t.space_id)};
 if (op === 'tool_save') return saveTool(t, sourceDir(t, b.path), notify);
 if (op === 'tool_remove') return removeTool(t, b.name);
 if (op === 'api') return b.name ? apiOf(String(b.name)) : {exports: apiList(), tools: toolNames(), how: tr("Pass name to inspect an export, such as HeraldExtension, ExtensionTool or taskCreate.", "带 name 看某个导出的声明，如 HeraldExtension、ExtensionTool、taskCreate")};

 const list = installedExtensions();
 if (op === 'list') return {
  installed: Object.fromEntries(Object.entries(list).map(([n, x]) => {
   const live = modules.extensions ? undefined : extensions.find(e => e.name === n);
   return [n, {version: x.version, running: live ? live.manifest.version : null, ...(x.off ? {off: x.off} : live ? {} : {off: tr("Failed to load. See op=logs.", "没有加载成功，看 op=logs")}), hotReload: live ? needsRestart(live, true) || tr("Ready", "可以") : undefined,
    tools: Object.keys(live?.tools || {}), status: (() => { try { return live?.status?.(); } catch (e: any) { return [String(e?.message)]; } })(), olderVersions: (x.history || []).map(h => `${h.version}（${h.sha256.slice(0, 8)}）`)}];
  })),
  repository: existsSync(APP_EXT) ? readdirSync(APP_EXT).filter(n => existsSync(join(APP_EXT, n, 'index.ts'))) : [],
  ownTools: ownTools(t.space_id).map(x => x.name),
 };
 if (op === 'logs') {
  const name = String(b.name || '');
  if (!list[name]) throw fail(tr("No installed extension named {name}.", "{name} 不是自装扩展", {name}), 404);
  return {name, lines: await extensionLogs(name)};
 }
 if (op === 'source') return sourceTo(t, list, b);
 if (modules.extensions && ['install','enable','rollback','check','try'].includes(op)) {
  throw fail(tr('This deployment selects extensions with HERALD_MODULES. Update the module file and restart.',
   '本实例由 HERALD_MODULES 指定扩展。请修改模块清单并重启。'),409);
 }
 if (op === 'check') return staged(t, b, async (_d, name, i) => ({ok: true, name, version: i.manifest.version, sha256: i.sha256.slice(0, 16), files: i.files, reach: i.reach, hosts: i.hosts, paths: i.paths, tools: i.tools, note: tr("Installation checks passed. Use op=try in the sandbox.", "通过安装检查。再用 op=try 在沙箱里跑一遍")}));
 if (op === 'try') return staged(t, b, async (dir, name) => {
  // Readable for the sandbox's user (the service's umask is 077).
  const open = (d: string) => { chmodSync(d, 0o755); for (const n of readdirSync(d)) { const f = join(d, n); if (statSync(f).isDirectory()) open(f); else chmodSync(f, 0o644); } };
  open(dir);
  return runTrial(name, dir, {secrets: b.secrets, mock: Array.isArray(b.mock) ? b.mock : undefined, call: b.tool ? {tool: String(b.tool), args: b.args || {}} : undefined, start: b.start === true});
 });
 if (op === 'disable' || op === 'enable' || op === 'rollback' || op === 'remove') {
  const name = String(b.name || ''), x = list[name];
  if (!x) throw fail(tr("{name} is not an installed extension. Built-ins are managed by deployment.", "{name} 不是自装扩展（仓库里的扩展随部署管理）", {name}), 404);
  if (op === 'rollback') {
   const h = (x.history || []).find(v => b.version ? v.version === String(b.version) || v.sha256.startsWith(String(b.version)) : true);
   if (!h) throw fail(tr("No earlier version is available.", "没有可以退回的旧版本"), 404);
   if (fingerprint(versionDir(name, h)) !== h.sha256) throw fail(tr("The previous version has changed since approval and cannot be enabled.", "旧版本的文件和批准时不一致，不能启用"), 409);
   const {history = [], off: _o, boots: _b, ...cur} = x;
   list[name] = {...h, history: [cur as Version, ...history.filter(v => v !== h)].slice(0, HISTORY)};
  } else if (op === 'enable') {
   if (fingerprint(versionDir(name, x)) !== x.sha256) throw fail(tr("Files have changed since approval and cannot be enabled.", "文件和批准时的指纹不一致，不能启用"), 409);
   delete x.off;
   x.boots = 0;
  } else if (op === 'disable') x.off = tr("Disabled by the owner", "本人停用");
  else delete list[name];
  // Loaded first: a version that can't be loaded leaves the list as it was.
  const on = list[name] && !list[name].off ? versionDir(name, list[name]) : null;
  const r = modules.extensions ? {hot:false,note:tr('Updated the installation record.','已更新安装记录。')} : await apply(name, on);
  saveInstalled(list);
  event('config', tr("Installed extension {name}: {second}", "自装扩展 {name}：{second}", {name, second: {disable: tr('disabled','停用'), enable: tr('enabled','启用'), rollback: tr('rolled back to {version}','退回 {version}',{version:list[name]?.version}), remove: tr('removed','卸载')}[op]}), t.space_id, t.id);
  return {ok: true, name, ...(list[name] ? {version: list[name].version} : {}), ...r};
 }
 if (op !== 'install') throw fail(tr("Choose one of {OPS}.", "op 只能是 {OPS}", {OPS}));
 // Code the agent wrote runs inside the service once installed: off unless the deployment turns it on (profile selfInstall).
 if ((profile as any).selfInstall !== true) throw fail(tr("Extension installation is disabled in this deployment. Use op=tool_save for a task tool or ask {OWNER} to install the extension.", "这个部署没有开启自装扩展（profile 的 selfInstall）；可以用 op=tool_save 写在容器里跑的小工具，或把扩展交给{OWNER}手动安装", {OWNER}), 403);
 return staged(t, b, async (stage, name, info) => {
  const x = list[name];
  if (x?.sha256 === info.sha256 && !x.off) return {ok: true, installed: name, version: x.version, note: tr("This version is already installed.", "这一份已经装着")};
  let o: any = {}; try { o = JSON.parse(t.origin || '{}'); } catch {}
  const locale = localeForOrigin({ownerDM:true});
  const summary = [
   ...(ownerSpoke(t) ? [] : [translate(locale, "You approved a request from {first} (task {second}). This approval covers the code implementing that request.", "来自{first}的请求，你批准过这条请求（任务 {second}）；改法是按对方的要求写的，这里批准的是代码本身", {first: o.senderName || o.senderId || translate(locale,'another user','别人'), second: t.id.slice(0, 8)})]),
   translate(locale, "Install extension {name} {second} ({third}): {fourth}", "安装扩展 {name} {second}（{third}）：{fourth}", {name, second: info.manifest.version, third: x ? translate(locale,'update from {version}','更新，现有 {version}',{version:x.version}) : translate(locale,'new','新装'), fourth: String(info.manifest.description || '').slice(0, 200)}),
   translate(locale, "Code runs in the {AGENT} service process. Capabilities: {second}{third}", "代码会在 {AGENT} 服务进程里运行。能力：{second}{third}", {AGENT, second: info.reach.join('、') || translate(locale,'none detected','无特别'), third: info.tools.length ? translate(locale,'. Tools: {tools}','；工具：{tools}',{tools:info.tools.join(', ')}) : ''}),
   ...(info.hosts.length ? [translate(locale, "Declared addresses: {first}", "代码里写明的地址：{first}", {first: info.hosts.join('、')})] : []), ...(info.paths.length ? [translate(locale, "Declared server paths: {first}", "代码里写明的服务器路径：{first}", {first: info.paths.join('、')})] : []),
   translate(locale, "{first} files, {second} KB: {third}{fourth}", "{first} 个文件，{second} KB：{third}{fourth}", {first: info.files.length, second: Math.round(info.bytes / 1024), third: info.files.slice(0, 15).join(' '), fourth: info.files.length > 15 ? ' …' : ''}),
   translate(locale, "Runtime-generated paths and addresses are outside this static scan. Fingerprint {first}. File changes require fresh approval.", "以上是从代码里扫出来的，运行时拼出来的地址和路径扫不到。指纹 {first}（文件再改就要重新批准）。", {first: info.sha256.slice(0, 16)}),
  ].join('\n');
  const approval = await requireApproval(t, 'extension.install', info.sha256, summary, 15 * 60e3, {anyTask: true});
  try {
   linkCore();
   const v: Version = {version: info.manifest.version, sha256: info.sha256, installed: now(), task: t.id, approval};
   const dir = versionDir(name, v);
   if (!existsSync(dir)) { mkdirSync(dirname(dir), {recursive: true}); cpSync(stage, dir, {recursive: true}); }
   if (fingerprint(dir) !== info.sha256) throw new Error(tr("Written files do not match the approved version.", "写入的文件和批准的不一致"));
   const r = await apply(name, dir);
   // Read again: the list may have changed while he was deciding.
   const cur = installedExtensions(), was = cur[name];
   const {history = [], off: _o, boots: _b, ...old} = was || {} as any;
   cur[name] = {...v, history: was ? [old, ...history].slice(0, HISTORY) : []};
   saveInstalled(cur);
   event('config', tr("Owner approval {approval} installed {name} {version}{fourth}", "本人批准（{approval}）安装扩展 {name} {version}{fourth}", {approval, name, version: v.version, fourth: r.hot ? tr(' and loaded it immediately','，已热加载') : tr('. {AGENT} will restart','，{AGENT} 将重启',{AGENT})}), t.space_id, t.id);
   return {ok: true, installed: name, version: v.version, ...r};
  } catch (e: any) {
   // His approval stands for these exact files: keep it usable for the next attempt.
   const restored = db.prepare(`UPDATE op_approvals SET status='approved' WHERE id=? AND status='used'
    AND EXISTS (SELECT 1 FROM tasks WHERE id=op_approvals.task_id AND status NOT IN ('cancelled','paused'))
    AND EXISTS (SELECT 1 FROM tasks WHERE id=? AND status='running' AND attempts=?)`).run(approval, t.id, t.attempts);
   if (!restored.changes) throw fail(tr("Installation failed because the task or approval expired.", "安装失败，原任务或批准已经结束"), 409);
   throw fail(tr("Approved ({approval}), but installation failed: {second}. Approval remains valid. Retry install with the same files after fixing the issue.", "已批准（{approval}），但安装失败：{second}。批准仍有效，修好后用同样的文件再 install 一次", {approval, second: String(e?.message || e).slice(0, 300)}), 500);
  }
 });
}

/** The service's journal lines of one extension (its console output carries [name]). */
function extensionLogs(name: string): Promise<string[]> {
 return new Promise(done => {
  const p = spawn('journalctl', ['-u', instance.service, '--since', '-24h', '--no-pager', '-o', 'short-iso', '-g', `\\[(extension )?${name}\\]`, '-n', '60'], {stdio: ['ignore', 'pipe', 'ignore']});
  let out = '';
  p.stdout.on('data', d => { if (out.length < 40000) out += d; });
  p.on('error', () => done([tr("Could not read logs.", "读不到日志")]));
  p.on('close', () => done(redact(out).split('\n').filter(Boolean).map(l => l.slice(0, 300))));
 });
}
