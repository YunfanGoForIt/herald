// Path validation, candidate file collection, hashing, and constants for controlled self-code management.
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {root} from '../../store.ts';
import {sessionHome, workspaceOf} from '../../container/files.ts';

export const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});

export const APP_ROOT = resolve('.');
export const BACKUP_ROOT = join(root, 'control', 'self-deploy-backups');
export const PENDING_NOTIFY = join(root, 'control', 'self-deploy-notify.json');
export const MAX_FILES = 200;
export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_BACKUPS = 20;

const ALLOWED_PREFIXES = [
 'core/', 'channels/', 'harnesses/', 'extensions/', 'mcp/',
 'prompts/', 'config/', 'web/', 'docs/', 'deploy/', 'tests/',
];
const ALLOWED_TOP_FILES = new Set(['package.json', 'pnpm-lock.yaml', 'index.html', 'vite.config.ts']);
const SENSITIVE_PREFIXES = [
 'core/access/', 'core/broker/', 'core/auth/', 'core/db/', 'core/api/chat/',
 'core/container/', 'core/tools/', 'core/protocols/', 'core/sdk/', 'deploy/',
];
const SENSITIVE_FILES = new Set([
 'core/store.ts', 'core/main.ts', 'core/api/auth.ts', 'core/api/users.ts',
 'core/api/backup.ts', 'core/api/artifacts.ts', 'core/sdk.ts',
 'core/extension-loader.ts', 'config/profile.json', 'package.json', 'vite.config.ts',
]);
const FORBIDDEN_SEGMENTS = new Set(['.git', '.env', 'secrets', 'node_modules']);
const SAFE_PATH_RE = /^[A-Za-z0-9._/-]+$/;

export type Candidate = {rel: string, content: Buffer, sensitive: boolean};

export const touchesWeb = (rels: string[]) => rels.some(r => r.startsWith('web/') || r === 'index.html' || r === 'vite.config.ts');

/** Validates a relative path inside the application tree. Throws 400/403 on violation; returns normalized posix path. */
export function validateSelfCodePath(rel: string): string {
 const norm = String(rel || '').replace(/\\/g, '/').trim();
 if (!norm || norm.includes('\0') || norm.startsWith('/') || !SAFE_PATH_RE.test(norm)) throw fail(`非法目标路径：${rel}`);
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

export function resolveCandidateFiles(t: any, b: any): Candidate[] {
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

export function hashCandidates(cands: Candidate[]): string {
 const h = createHash('sha256');
 for (const c of cands) {
  h.update(c.rel);
  h.update('\0');
  h.update(c.content);
  h.update('\0');
 }
 return h.digest('hex');
}
