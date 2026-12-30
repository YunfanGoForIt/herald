#!/usr/bin/env node
// Herald CLI: send short requests to Herald, fetch results and load this account's extension commands;
// and admin commands. Needs Node.js 26.15.1+, no dependencies. Config lives in ~/.config/herald/config.json (mode 600).
// Versioning: bump the last number by one for every release (0.0.1, 0.0.2, ...) and set RELEASED to the release
// date in the deployment's time zone (VERSION_LABEL names its offset); every place that shows the version shows the date with it.
import {readFileSync, writeFileSync, mkdirSync, existsSync, statSync, createWriteStream, createReadStream, realpathSync, renameSync, chmodSync, unlinkSync, openSync, readSync, closeSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {join, basename, relative} from 'node:path';
import {spawn} from 'node:child_process';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

const VERSION = '0.2.1', RELEASED = '2026-12-30';
// The release date's time zone: the server writes its own offset here when it serves this file (cliText).
const RELEASE_ZONE = 'UTC+8';
const VERSION_LABEL = `${VERSION} (released ${RELEASED}, ${RELEASE_ZONE})`;
const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'herald');
const CONFIG = join(CONFIG_DIR, 'config.json');
const CLIENT_CACHE = join(CONFIG_DIR, 'client-cache.json');
const load = () => { try { return JSON.parse(readFileSync(CONFIG, 'utf8')); } catch { return {}; } };
const save = c => { mkdirSync(CONFIG_DIR, {recursive: true, mode: 0o700}); writeFileSync(CONFIG, JSON.stringify(c, null, 2), {mode: 0o600}); };
const cfg = load();
// The installer fixes the source of executable updates and extension code. --server selects an API.
const RELEASE_SERVER = 'http://127.0.0.1:18760';
function baseUrl(value) {
 const u = new URL(value);
 const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
 if (u.username || u.password || u.search || u.hash || (u.protocol !== 'https:' && !(loopback && u.protocol === 'http:'))) {
  throw new Error('A Herald server needs HTTPS (or HTTP on localhost) and no embedded credentials, query or fragment.');
 }
 return u.href.replace(/\/+$/, '');
}
const releaseServer = baseUrl(RELEASE_SERVER);
const [cmd, ...rest] = process.argv.slice(2);
const serverArg = cmd === 'login' ? rest.indexOf('--server') : -1;
const selected = baseUrl((serverArg >= 0 && rest[serverArg + 1]) || process.env.HERALD_SERVER || cfg.server || releaseServer);
const server = () => selected;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
function forgetAccount() {
 for (const field of ['key', 'keyServer', 'id', 'name', 'role', 'lastTask', 'cursors']) delete cfg[field];
 try { unlinkSync(CLIENT_CACHE); } catch {}
}
// Older configs wrote the API URL alongside their key. Overrides must never inherit that credential.
if (cfg.key && baseUrl(cfg.keyServer || cfg.server || releaseServer) !== selected) forgetAccount();

// ---------------------------------------------------------------------------------------------
// Tiers and help
// ---------------------------------------------------------------------------------------------
// Accounts come in three tiers: owner (everything), friend (asks, files and what extensions offer), visitor (asks
// only). Help shows each person what their tier can use; the server enforces the same rules.
const TIERS = ['visitor', 'friend', 'owner'];
const tierOf = role => role === 'owner' ? 'owner' : role === 'friend' || role === 'guest' ? 'friend' : role === 'visitor' ? 'visitor' : null;
const rank = t => TIERS.indexOf(t || 'visitor');
const TIER_NAME = {owner: 'owner', friend: 'friend', visitor: 'visitor'};
const tierCan = (tier, ask = 'questions') => tier === 'owner' ? 'everything' : tier === 'friend' ? [ask, ...cliExtras.friendCan, 'files'].join(', ') : 'questions only';
/** Help for the capabilities available after a visitor is upgraded. */
const visitorNote = () => { const l = [...cliExtras.friendCan, 'file storage']; return `${l.length > 1 ? l.slice(0, -1).join(', ') + ' and ' + l.at(-1) : l[0]} need a friend account: ask the owner.`; };
const commandTier = c => c.tier || (c.owner ? 'owner' : 'friend');

// Help works like a command index: herald help lists every command this account may use, one line
// each, grouped; herald help <command> (or herald <command> --help) has the details and examples. Each command
// carries {group, summary, detail?(tier)}; detail returns lines and may hide lines with at(tier, minTier, line).
// Topics (helpTopics) are extra pages such as "results"; extensions add commands and topics the same way.
const CORE_GROUPS = [['ask', 'Ask Herald'], ['files', 'Results and files'], ['account', 'Account'], ['more', 'More']];
// Authenticated extensions add to the core commands: help groups placed after a
// core one, what a friend account can do, help examples and tagline, extra lines in the help of ask / cancel / files,
// upload targets for herald put ({key, names, usage, help, defaultDir}), and admin options ({key, names, usage, help,
// column(user)}) for herald admin.
const cliExtras = {groups: [], friendCan: [], examples: [], taglines: [], askHelp: [], cancelHelp: [], filesHelp: [], putTargets: [], adminOptions: []};
/** The core groups with each extension group right after the one it names (else before "more"). */
function groupList() {
 const out = [...CORE_GROUPS];
 for (const g of cliExtras.groups) {
  const i = out.findIndex(([id]) => id === g.after);
  out.splice(i >= 0 ? i + 1 : out.length - 1, 0, [g.id, g.title]);
 }
 return out;
}
const helpTopics = {};
const at = (tier, min, ...lines) => rank(tier) >= rank(min) ? lines : [];
const only = (tier, t, ...lines) => tier === t ? lines : [];
const summaryOf = c => c.summary || String(c.help || '').split('\n')[0].replace(/^\S+(\s\S+)*?\s{2,}/, '').trim();
const visible = (c, tier) => rank(tier) >= rank(commandTier(c));
function helpText(role) {
 const tier = tierOf(role) || 'visitor', signedIn = !!tierOf(role);
 const list = Object.entries(commands).filter(([k, c]) => !c.hidden && visible(c, tier) && (c.group || c.help || c.summary));
 const w = Math.max(...list.map(([k]) => k.length)) + 3;
 const groups = groupList().map(([g, title]) => [title, list.filter(([, c]) => (c.group || 'more') === g).sort(([, x], [, y]) => (x.order || 0) - (y.order || 0))]).filter(([, l]) => l.length)
  .map(([title, l]) => `${title.toUpperCase()}\n${l.map(([k, c]) => `  ${k.padEnd(w)}${summaryOf(c)}`).join('\n')}`).join('\n\n');
 const topics = Object.entries(helpTopics).filter(([, t]) => rank(tier) >= rank(t.tier || 'visitor'));
 const ex = rank(tier) >= 1 ? [
  'herald ask "Explain this error and suggest a fix" -f error.log',
  ...cliExtras.examples] : ['herald ask "Explain this error and suggest a fix" -f error.log', 'herald ask -c "Go into more detail"', 'herald status'];
 return [
  `herald ${VERSION_LABEL} — ask Herald${rank(tier) >= 1 ? cliExtras.taglines.map(x => ', ' + x).join('') : ' questions'}`,
  signedIn ? `Account: ${cfg.name ? cfg.name + ' · ' : ''}${TIER_NAME[tier]} (${tierCan(tier)}) — details: herald whoami` : 'Not signed in: run herald login. Signed-in accounts see every command they can use.',
  '', 'Usage:', '  herald <command> [arguments]', '  herald help <command>        details and examples (same as herald <command> --help)',
  '', 'Examples:', ...ex.map(x => '  ' + x), '', groups, '',
  // One topic a line, aligned like the command groups (a single long line wraps badly).
  ...(topics.length ? ['GUIDES', ...topics.map(([k, t]) => `  ${('help ' + k).padEnd(14)}${t.summary}`), ''] : []),
  ...(tier === 'visitor' && signedIn ? [visitorNote()] : []),
  'The CLI checks for updates automatically.', ''].join('\n');
}
function commandHelp(name, role) {
 const tier = tierOf(role) || 'visitor';
 const topic = helpTopics[name];
 if (topic && rank(tier) >= rank(topic.tier || 'visitor')) return topic.detail(tier).join('\n') + '\n';
 const c = Object.hasOwn(commands, name) && commands[name];
 if (!c) return null;
 if (!visible(c, tier)) return `herald ${name}: ${summaryOf(c)}\nNeeds a${commandTier(c) === 'owner' ? 'n owner' : ' friend'} account; yours is ${tierOf(role) ? TIER_NAME[tier] : 'not signed in'}.\n`;
 if (c.see && c.see !== name) return commandHelp(c.see, role);
 const [h0, ...hr] = String(c.help || name).split('\n'), [, use, note] = h0.match(/^(.*?)(?:\s{2,}(.*))?$/);
 const lines = c.detail ? c.detail(tier) : [`Usage: herald ${use}`, '', summaryOf(c), ...(note && note !== summaryOf(c) ? [note] : []), ...hr.map(x => x.trim())];
 return lines.join('\n') + '\n';
}
function suggest(word) {
 const d = (a, b) => { const m = Array.from({length: a.length + 1}, (_, i) => [i]); for (let j = 1; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return m[a.length][b.length]; };
 const best = [...Object.keys(commands), ...Object.keys(helpTopics)].map(k => [k, d(String(word), k)]).sort((x, y) => x[1] - y[1])[0];
 return best && best[1] <= 2 ? best[0] : null;
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

async function api(path, {method = 'GET', body, raw = false, auth = true, tries: retries, throws = false, headers: extraHeaders, allow304 = false, returnMeta = false, timeoutMs, deadline = Infinity} = {}) {
 const bail = throws ? (m, code, fromHerald = false) => { throw Object.assign(new Error(m), {code, fromHerald}); } : die;
 const headers = {'accept-language': 'en', ...extraHeaders};
 if (auth) { if (!cfg.key) die('Not signed in: run herald login'); headers.authorization = `Bearer ${cfg.key}`; }
 if (body !== undefined) headers['content-type'] = 'application/json';
 const defaultTimeout = raw ? 0 : /^\/api\/cli\/(compute|ask)/.test(path) ? 180000 : 60000;
 const effectiveTimeout = timeoutMs ?? defaultTimeout;
 const expired = () => { throw Object.assign(new Error('Request timed out'), {code: 124}); };
 let r, signal;
 // Brief network hiccups (and service restarts) are retried; POSTs (ask) are tried once unless caller passes tries.
 const tries = retries || (method === 'POST' ? 1 : 5);
 for (let i = 1; ; i++) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) expired();
  let retryWait = 2000 * i;
  try {
   const wait = Math.ceil(Math.min(remaining, effectiveTimeout || Infinity));
   signal = Number.isFinite(wait) ? AbortSignal.timeout(wait) : undefined;
   r = await fetch(server() + path, {method, headers, redirect: 'error', signal, body: body === undefined ? undefined : JSON.stringify(body)});
   if (![429, 502, 503, 504].includes(r.status) || i >= tries) break;
   if (r.status === 429) {
    const ra = Number(r.headers?.get?.('retry-after'));
    if (Number.isFinite(ra) && ra > 0) retryWait = Math.min(30000, Math.round(ra * 1000));
   }
  } catch (e) {
   if (deadline !== Infinity && (Date.now() >= deadline || (signal?.aborted && remaining <= effectiveTimeout))) expired();
   if (i >= tries) bail(`Cannot reach Herald (${server()}): ${e.cause?.code || e.name || e.message}`);
  }
  await sleep(Math.max(0, Math.min(retryWait, deadline - Date.now())));
 }
 if (allow304 && r.status === 304) return returnMeta ? {status: 304, data: null, etag: r.headers?.get?.('etag') || null} : null;
 if (raw && r.ok) return r;
 const text = await r.text().catch(e => {
  if (deadline !== Infinity && signal?.aborted) expired();
  bail('Could not read the response: ' + e.message);
 });
 // A non-JSON body is a page from the gateway in front of Herald (Cloudflare), not Herald's answer: say so instead of
 // printing HTML, and warn that a submit may still have gone through.
 let data, json = true; try { data = JSON.parse(text); } catch { json = false; data = {error: /^\s*</.test(text) ? `HTTP ${r.status} from the gateway in front of Herald (no answer from Herald itself)${method === 'POST' ? '. The request may still have gone through: check herald status before sending it again' : ''}` : text.slice(0, 300)}; }
 if (!r.ok) bail(`Herald: ${data.error || r.status}`, throws ? r.status : r.status === 401 ? 3 : 1, json);
 return returnMeta ? {status: r.status, data, etag: r.headers?.get?.('etag') || null} : data;
}

function parse(argv, flags = {}, opts = {}) {
 const out = {_: []};
 let endOpts = false;
 for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (endOpts) { out._.push(a); continue; }
  if (a === '--') { endOpts = true; continue; }
  const eq = a.startsWith('--') ? a.indexOf('=') : -1;
  const key = eq > 0 ? a.slice(0, eq) : a;
  const name = Object.keys(flags).find(k => flags[k].names.includes(key));
  if (!name) {
   if (opts.strict && a.startsWith('-') && a !== '-') {
    die(`Unknown option: ${key}${opts.hint ? `. Run herald help ${opts.hint} for valid options.` : ''}`, 2);
   }
   out._.push(a); continue;
  }
  const f = flags[name];
  if (f.bool) out[name] = true;
  else if (f.optional) {
   if (eq > 0) out[name] = a.slice(eq + 1);
   else if (i + 1 < argv.length && !argv[i + 1].startsWith('-') && (!f.match || f.match(argv[i + 1]))) out[name] = argv[++i];
   else out[name] = true;
  } else {
   const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
   if (val === undefined) die(`Missing value for ${key}`, 2);
   if (f.multi) (out[name] ||= []).push(val);
   else out[name] = val;
  }
 }
 return out;
}

const readStdin = async () => { if (process.stdin.isTTY) return ''; let s = ''; for await (const c of process.stdin) s += c; return s; };
const human = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GB' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(0) + ' KB' : n + ' B';
const sha256Of = p => new Promise((res, rej) => { const h = createHash('sha256'); createReadStream(p).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
const CHUNK = 8 * 1024 * 1024;
async function runPool(items, concurrency, fn) {
 const results = new Array(items.length);
 let next = 0;
 await Promise.all(Array.from({length: Math.min(Math.max(1, concurrency), items.length)}, async () => {
  while (next < items.length) {
   const idx = next++;
   results[idx] = await fn(items[idx], idx);
  }
 }));
 return results;
}
/** Resumable upload of one local file to a workspace path; verified end to end by SHA-256. No Herald run is involved. */
async function upload(local, remote, target, {quiet = false, space} = {}) {
 const size = statSync(local).size, q = `path=${encodeURIComponent(remote)}${space ? `&space=${encodeURIComponent(space)}` : ''}${target ? `&${target.key}=${encodeURIComponent(target.id)}` : ''}`, tty = !quiet && process.stderr.isTTY;
 // Small single-chunk files skip the preflight GET and fall back to partial lookup only on 409.
 const resumeOffset = async () => {
  const {partial} = await api(`/api/cli/upload?${q}`);
  if (!Number.isSafeInteger(partial) || partial < 0) die('Invalid resume offset from the server');
  if (partial > size) die(`The unfinished upload for ${remote} is larger than the local file. Choose a new destination or remove the stale partial file first.`);
  return partial;
 };
 let partial = size > CHUNK ? await resumeOffset() : 0;
 const fd = openSync(local, 'r'), buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, size))), started = Date.now();
 let offset = partial, result = null, hash = partial === 0 ? createHash('sha256') : null;
 let highWater = offset, conflicts = 0;
 try {
  do {
   const n = readSync(fd, buf, 0, Math.min(CHUNK, size - offset), offset);
   if (!n && offset < size) die(`File changed while uploading: ${local}. Retry with a stable file.`);
   const slice = buf.subarray(0, n);
   let fellBack = false;
   for (let i = 1; ; i++) {
    let r, d;
    try { r = await fetch(`${server()}/api/cli/upload?${q}&offset=${offset}&total=${size}`, {method: 'PUT', redirect: 'error', headers: {authorization: `Bearer ${cfg.key}`, 'content-type': 'application/octet-stream'}, body: slice}); d = await r.json().catch(() => ({})); }
    catch (e) { if (i >= 6) die(`Upload interrupted (${e.cause?.code || e.message}); run the same command again to resume`); await sleep(2000 * i); continue; }
    if (r.ok) { result = d; break; }
    if (r.status === 409) {
     offset = await resumeOffset();
     if (offset > highWater) { highWater = offset; conflicts = 0; }
     else if (++conflicts >= 3) die(`Upload made no progress for ${remote}. Stop other uploads to this path and retry.`);
     partial = offset;
     hash = null;
     fellBack = true;
     break;
    }
    if (r.status >= 500 && r.status !== 507 && i < 6) { await sleep(2000 * i); continue; }
    die(`Herald: ${d.error || r.status}`);
   }
   if (fellBack) continue;
   if (hash) hash.update(slice);
   if (result?.sha256) offset = size;
   else {
    if (!n || result?.partial !== offset + n) die(`Invalid upload acknowledgement for ${remote}. Retry to resume.`);
    offset = result.partial;
    if (offset > highWater) { highWater = offset; conflicts = 0; }
   }
   if (tty) process.stderr.write(`\r\x1b[K${basename(local)}  ${human(offset)} / ${human(size)}  ${Math.round(offset / Math.max(1, size) * 100)}%  ${human((offset - partial) / Math.max(1, (Date.now() - started) / 1000))}/s`);
   // An equal-length .part still needs an empty PUT to publish it and return the digest.
  } while (!result?.sha256);
 } finally { closeSync(fd); if (tty) process.stderr.write('\r\x1b[K'); }
 const local256 = hash ? hash.digest('hex') : await sha256Of(local);
 if (result?.sha256 !== local256) die(`Checksum mismatch for ${local} (local ${local256}, server ${result?.sha256}); run again to re-upload`);
 return {path: result.path, size, sha256: local256, resumed: partial > 0};
}
/** Local files and folders → [local, remote] pairs (folders recursively, hidden entries skipped). */
function expand(list, dir, limit = Infinity) {
 const out = [], destinations = new Set();
 const walk = (p, rel) => {
  const st = statSync(p);
  if (st.isDirectory()) {
   for (const e of readdirSync(p)) if (!e.startsWith('.')) walk(join(p, e), `${rel}/${e}`);
  } else if (st.isFile()) {
   if (out.length >= limit) die(`At most ${limit} attachments per request. Split them or send an archive.`);
   const dest = `${dir}/${rel}`.replace(/\/+/g, '/');
   if (destinations.has(dest)) die(`Duplicate upload destination: ${rel}. Rename one file or attach its parent folder.`);
   destinations.add(dest);
   out.push([p, dest]);
  }
 };
 for (const p of list) {
  if (!existsSync(p)) die(`Not found: ${p}`);
  const before = out.length;
  walk(p, basename(realpathSync(p)));
  if (out.length === before) die(`No uploadable files in ${p}`);
 }
 return out;
}
const open = url => { const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
 try { spawn(cmd, process.platform === 'win32' ? ['/c', 'start', '', url] : [url], {stdio: 'ignore', detached: true}).unref(); } catch {} };
const short = id => String(id).slice(0, 8);
const when = iso => { const d = new Date(iso), p = n => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const STATUS = {queued: 'queued', scheduled: 'scheduled', running: 'running', complete: 'done', blocked: 'failed', cancelled: 'cancelled', awaiting_approval: 'awaiting approval', paused: 'paused'};

const FOLLOW_STEPS = [1500, 2500, 4000, 6000];
async function follow(id, {quiet = false, timeoutMs = 0, json = false} = {}) {
 const started = Date.now();
 let last = '', dots = 0, step = 0;
 const tty = process.stderr.isTTY;
 process.on('SIGINT', () => { if (tty) process.stderr.write('\n'); console.error(`Request ${short(id)} is still running on the server. Check later with herald status ${short(id)}, or stop it with herald cancel ${short(id)}`); process.exit(130); });
 const deadline = timeoutMs > 0 ? started + timeoutMs : Infinity;
 let seen = 0, t;
 for (;;) {
  try {
   t = await api(`/api/cli/tasks/${encodeURIComponent(id)}`, {deadline});
  } catch (err) {
   if (err.code !== 124) throw err;
   if (json) console.log(JSON.stringify({...(t || {id, status: 'unknown'}), timedOut: true}, null, 2));
   else console.error(`Timed out waiting for ${id}. Check later: herald status ${id}`);
   return 124;
  }
  const finished = ['complete', 'blocked', 'cancelled', 'paused'].includes(t.status);
  if (json && (!timeoutMs || finished)) {
   console.log(JSON.stringify(t, null, 2));
   return !timeoutMs || t.status === 'complete' ? 0 : 1;
  }
  // Progress Herald sent while working (and what it said before waiting for a job), each printed once.
  let gotMessage = false;
  for (const m of t.messages || []) if (m.id > seen) {
   seen = m.id;
   gotMessage = true;
   if (json) continue;
   if (tty) process.stderr.write('\r\x1b[K');
   console.log(`[${when(m.at)}] ${m.text}\n`);
   last = '';
  }
  if (finished) {
   if (tty && !quiet) process.stderr.write('\r\x1b[K');
   if (t.status === 'complete') console.log(t.result || '(Herald returned no content)');
   else if (t.status === 'paused') console.log(`[paused] Check later: herald status ${t.id} or stop it: herald cancel ${t.id}`);
   else console.log(`[${STATUS[t.status]}] ${t.error || ''}`.trim() + (t.status === 'blocked' ? `\nTo try again with the same context: herald ask -c ${t.id} "<what to do>"` : ''));
   return t.status === 'complete' ? 0 : 1;
  }
  const remaining = Math.max(0, deadline - Date.now());
  if (tty && !quiet) {
   const s = `${STATUS[t.status] || t.status}${t.nextWake ? ` (waiting for a job; checks again by ${when(t.nextWake)})` : ''} ${Math.round((Date.now() - started) / 1000)}s ${'.'.repeat(dots++ % 4)}`;
   if (s !== last) process.stderr.write('\r\x1b[K' + s); last = s;
  }
  if (gotMessage) step = 0;
  const delay = t.status === 'scheduled' ? 10000 : FOLLOW_STEPS[Math.min(step++, FOLLOW_STEPS.length - 1)];
  await sleep(Math.min(delay, remaining));
 }
}

// ---------------------------------------------------------------------------------------------
// Automatic update (always on, cannot be turned off). Every run needs a local stamp saying "update check done,
// this CLI is the latest", which the server hands out only when this exact file (by sha256) is the latest; it
// expires after an hour (the server decides). Without a valid stamp the CLI checks, installs the new version and re-runs itself.
// ---------------------------------------------------------------------------------------------

const STAMP = join(CONFIG_DIR, 'update-stamp.json');
/** The changelog as text: since a version, 'latest' (the last few), or everything (''). */
async function changelogText(since) {
 const q = since === 'latest' ? '?latest=5' : since ? `?since=${encodeURIComponent(since)}` : '';
 const r = await fetch(`${releaseServer}/cli/changelog${q}`, {headers: {accept: 'text/plain'}, redirect: 'error'});
 if (!r.ok) throw new Error(`changelog: HTTP ${r.status}`);
 return await r.text();
}
async function ensureLatest() {
 const self = realpathSync(process.argv[1]);
 const sha = createHash('sha256').update(readFileSync(self)).digest('hex');
 let stamp = null; try { stamp = JSON.parse(readFileSync(STAMP, 'utf8')); } catch {}
 if (stamp?.source === releaseServer && stamp.sha === sha && Date.parse(stamp.expires) > Date.now()) return;
 let info;
 try { const r = await fetch(`${releaseServer}/cli/version?sha=${sha}`, {redirect: 'error'}); if (!r.ok) throw new Error(`HTTP ${r.status}`); info = await r.json(); }
 catch (e) { die(`Herald CLI update check failed (${e.cause?.code || e.message}); check your network and try again.`); }
 if (info.latest) {
  mkdirSync(CONFIG_DIR, {recursive: true, mode: 0o700});
  writeFileSync(STAMP, JSON.stringify({...info.stamp, source: releaseServer}, null, 2), {mode: 0o600});
  return;
 }
 if (process.env.HERALD_JUST_UPDATED === sha) die(`Herald CLI still differs from the latest after updating; reinstall: curl -fsSL ${releaseServer}/cli/install.sh | sh`);
 console.error(`Updating Herald CLI to ${info.version ? info.version + (info.released ? ` (released ${info.released}, ${RELEASE_ZONE})` : '') : 'the latest version'}…`);
 const r = await fetch(`${releaseServer}/cli/herald`, {redirect: 'error'});
 const code = Buffer.from(await r.arrayBuffer());
 if (!r.ok || createHash('sha256').update(code).digest('hex') !== info.sha) die('The downloaded update failed verification; try again later');
 const tmp = `${self}.new-${process.pid}`;
 try { writeFileSync(tmp, code, {flag: 'wx', mode: 0o755}); chmodSync(tmp, 0o755); renameSync(tmp, self); }
 catch (e) { try { unlinkSync(tmp); } catch {} die(`Cannot write ${self} (${e.code || e.message}); reinstall: curl -fsSL ${releaseServer}/cli/install.sh | sh`); }
 // Re-run the same command with the new version (which fetches its own stamp).
 const child = spawn(process.execPath, [self, ...process.argv.slice(2)], {stdio: 'inherit', env: {...process.env, HERALD_JUST_UPDATED: info.sha}});
 child.on('exit', (c, sig) => process.exit(sig ? 1 : c ?? 1));
 await new Promise(() => {});
}
// HERALD_HELP_DUMP=<file>: the server renders the public CLI page from the help itself (channels/cli/site.ts): no update
// check, no network; <file> holds the extension scripts of the tier to show.
const HELP_DUMP = process.env.HERALD_HELP_DUMP || '';
if (cmd !== 'logout' && !HELP_DUMP) await ensureLatest();

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------


// Every command, core and extension: commands.<name> = {help?, tier?, run(args)}; tier is the lowest account tier that
// may use it ('visitor' | 'friend' | 'owner'; default friend, owner: true = 'owner').
const commands = {};

commands.login = {tier: 'visitor', group: 'account', summary: 'Sign in with Feishu, or with a key the owner gave you', detail: () => [
 'Usage: herald login [--key <key>]', '',
 '  herald login                 sign in with Feishu in your browser (a new account waits for the owner\'s approval)',
 '  herald login --key <key>     sign in with a key the owner gave you'], run: async rest => {
 const o = parse(rest, {key: {names: ['--key', '-k']}, server: {names: ['--server']}});
 async function signIn(key) {
  forgetAccount();
  cfg.key = key.trim();
  const me = await api('/api/cli/me');
  Object.assign(cfg, {server: selected, keyServer: selected, id: me.id, name: me.name, role: me.role});
  save(cfg);
  console.log(`Signed in as ${me.name}`);
 }
 if (o.key) return signIn(o.key);
 const s = await api('/api/cli/login/start', {method: 'POST', auth: false, body: {}});
 console.log(`Sign in with Feishu in your browser (opening it now):\n${s.url}\n`);
 open(s.url);
 for (let i = 0; i < 200; i++) {
  await sleep(3000);
  const p = await api(`/api/cli/login/poll?code=${encodeURIComponent(s.code)}${s.pollSecret ? `&poll=${encodeURIComponent(s.pollSecret)}` : ''}`, {auth: false});
  if (p.status === 'done') return signIn(p.key);
  if (p.status === 'waiting') die(`${p.name}: ${p.message}`, 2);
  if (p.status === 'denied' || p.status === 'expired') die(p.message || 'Sign-in expired; try again');
 }
 die('Timed out waiting for sign-in; try again');
}};
commands.logout = {tier: 'visitor', group: 'account', summary: 'Sign out on this computer', run: async () => { forgetAccount(); save(cfg); console.log('Signed out'); }};
// Extensions add whoami lines: whoamiParts.push(async (me, tier) => [[label, value], ...]); they may also add fields to
// the --json output by returning [[null, {field: value}]].
const whoamiParts = [];
commands.whoami = {tier: 'visitor', group: 'account', summary: 'Your account: tier, limits, usage today', detail: () => [
 'Usage: herald whoami [--json]', '', 'Who you are signed in as, what your tier can use, and how much of your limits is used.',
 '  --json   the same as JSON (for scripts and agents)'], run: async rest => {
 const json = rest.includes('--json') || rest.includes('-j');
 const me = await api('/api/cli/me');
 if (me.role !== cfg.role || me.name !== cfg.name) { cfg.role = me.role; cfg.name = me.name; save(cfg); }
 const tier = tierOf(me.role) || 'visitor';
 const rows = [
  ['Tier', `${TIER_NAME[tier]} — ${tierCan(tier)}`],
  ['Sign-in', [me.feishu ? 'Feishu' : null, me.keyPrefix ? `key ${me.keyPrefix}…` : null].filter(Boolean).join(' · ') || '-'],
  ['Requests', `${me.usedToday} of ${me.daily} today${me.active != null ? ` · ${me.active}${me.maxActive ? ` of ${me.maxActive}` : ''} in progress` : ''}`]];
 const extra = {};
 const partResults = await Promise.all(whoamiParts.map(async f => { try { return await f(me, tier); } catch { return []; } }));
 for (const list of partResults) for (const [k, v] of list) { if (k === null) Object.assign(extra, v); else rows.push([k, v]); }
 if (me.workspace) rows.push([tier === 'visitor' ? 'Attachments' : 'Workspace', `${human(me.workspace.used)} of ${human(me.workspace.cap)}${me.workspace.fileCap ? ` (up to ${human(me.workspace.fileCap)} per file)` : ''}`]);
 rows.push(['Server', server()], ['CLI', VERSION_LABEL]);
 if (json) { console.log(JSON.stringify({...me, tier, ...extra, server: server(), cli: VERSION, cliReleased: RELEASED}, null, 2)); return; }
 console.log(`${me.name} (${me.id})`);
 for (const [k, v] of rows) console.log(`  ${k.padEnd(13)}${v}`);
 if (tier === 'visitor') console.log('\n' + visitorNote());
}};

commands.ask = {tier: 'visitor', group: 'ask', summary: 'Send a request and wait for the answer', detail: t => [
 'Usage: herald ask "<request>" [-f file|folder]... [options]', '',
 'Sends one request and waits for the answer. Herald answers it once and does not keep tracking it.',
 'The request can also come from stdin, or add - to append stdin to it.', '',
 'Options:',
 '  -f, --file <path>       attach files or folders (50 files total, unique destination paths)',
 ...only(t, 'visitor', '                          up to 50 MB per file and 1 GB in total'),
 ...at(t, 'friend', '                          small files only; for big data give a download link or a path on your server'),
 '  -c, --continue [id]     continue your previous request (or the given task id)',
 '  -t, --timeout <sec>     stop waiting after <sec> seconds and print the task id (exit 124; task keeps running)',
 '  --no-wait               return at once; read the answer later with herald status <id>',
 // --note: kept with the request; an extension that reads it says when to give one.
 ...(cliExtras.askHelp.length ? cliExtras.askHelp.flatMap(f => f(t)) : at(t, 'friend', '  --note "<task note>"    a short note describing the task (kept with the request)')),
 ...at(t, 'owner', '  --space <scene>         run it in another scene (default: private)',
  '  --executor <name>       run it on that executor (its id, e.g. claude-code) instead of the main one',
  '  --test                  a test: runs normally, but nothing from it goes into the knowledge library'),
 '', 'Examples:', '  herald ask "Summarize the method in this paper" -f paper.pdf', '  herald ask -c "Go into more detail"', '  git diff | herald ask "Review this change" -'], run: async rest => {
 const isTaskId = v => (/^[0-9a-f]{6,36}$/i.test(v) && /[0-9]/.test(v)) || /^[0-9a-f]{8}$|^[0-9a-f]{8}-[0-9a-f-]{4,27}$/i.test(v);
 const o = parse(rest, {
  file: {names: ['-f', '--file'], multi: true},
  cont: {names: ['-c', '--continue'], optional: true, match: isTaskId},
  timeout: {names: ['-t', '--timeout']},
  nowait: {names: ['--no-wait'], bool: true},
  space: {names: ['--space']},
  executor: {names: ['--executor']},
  note: {names: ['--note', '-m']},
  test: {names: ['--test'], bool: true},
 }, {strict: true, hint: 'ask'});
 // stdin is read only when no question was given (or '-' asks for it): agents often leave stdin open.
 let prompt = o._.filter(x => x !== '-').join(' ').trim();
 if (!prompt || o._.includes('-')) { const stdin = await readStdin(); if (stdin.trim()) prompt = prompt ? `${prompt}\n\n${stdin}` : stdin; }
 if (!prompt) die('Usage: herald ask "<question>" [-f file]...');
 let timeoutMs = 0;
 if (o.timeout !== undefined) {
  const secs = Number(o.timeout);
  if (!Number.isFinite(secs) || secs <= 0) die('Invalid --timeout: give a positive number of seconds', 2);
  timeoutMs = secs * 1000;
 }
 const contId = typeof o.cont === 'string' ? o.cont : o.cont ? cfg.lastTask : undefined;
 if (o.cont && !contId) die('No previous request to continue (or pass -c <task id>)');
 const tag = new Date().toISOString().replace(/\D/g, '').slice(2, 12) + '-' + Math.random().toString(16).slice(2, 6);
 const pairs = expand(o.file || [], `inbox/${tag}`, 50);
 let uploadSpace, previous = contId;
 if (pairs.length && (contId || o.space !== undefined || o.executor !== undefined)) {
  const plan = await api('/api/cli/ask/prepare', {method: 'POST', body: {continue: contId, space: o.space, executor: o.executor}});
  if (cfg.role === 'owner') uploadSpace = plan.space;
  previous = plan.previousId;
 }
 const uploaded = await runPool(pairs, 4, async ([local, remote]) => {
  const u = await upload(local, remote, null, {quiet: pairs.length > 1, space: uploadSpace});
  console.error(`Uploaded ${u.path} (${human(u.size)}, sha256 ${u.sha256.slice(0, 12)}…)`);
  return u.path;
 });
 const r = await api('/api/cli/ask', {method: 'POST', body: {prompt, uploaded, uploadSpace, continue: previous, space: o.space, executor: o.executor, note: o.note, test: o.test || undefined}});
 cfg.lastTask = r.id; save(cfg);
 if (o.nowait) { console.log(`Submitted: ${short(r.id)} (check with herald status ${short(r.id)})`); return; }
 process.exitCode = await follow(r.id, {timeoutMs});
}};
commands.status = {tier: 'visitor', group: 'ask', summary: 'Your recent requests, or the answer to one', detail: () => [
 'Usage: herald status [id] [--json] [-t <sec>]', '', '  herald status        your recent requests with their state',
 '  herald status <id>   wait for and print the answer to one request',
 '  --json               print one JSON snapshot of the list or a single request, including its progress',
 '  --json -t <sec>      with an id, wait up to <sec> seconds for completion',
 '                       on timeout, print the latest snapshot with timedOut: true and exit 124',
 '                       the request keeps running on the server'], run: async rest => {
 const o = parse(rest, {timeout: {names: ['-t', '--timeout']}, json: {names: ['--json'], bool: true}}, {strict: true, hint: 'status'});
 let timeoutMs = 0;
 if (o.timeout !== undefined) {
  const secs = Number(o.timeout);
  if (!Number.isFinite(secs) || secs <= 0) die('Invalid --timeout: give a positive number of seconds', 2);
  timeoutMs = secs * 1000;
 }
 if (o._[0]) {
  process.exitCode = await follow(o._[0], {quiet: true, timeoutMs, json: o.json});
  return;
 }
 const list = await api('/api/cli/tasks');
 if (o.json) { console.log(JSON.stringify(list, null, 2)); return; }
 if (!list.length) { console.log('No requests yet'); return; }
 for (const t of list) console.log(`${short(t.id)}  ${when(t.created)}  ${(STATUS[t.status] || t.status).padEnd(9)}  ${t.title.replace(/^命令行：/, '').slice(0, 60)}`);
 return;
}};
commands.cancel = {tier: 'visitor', group: 'ask', summary: 'Stop a request you no longer need', detail: t => [
 'Usage: herald cancel <id>', '', 'Stops the request.', ...cliExtras.cancelHelp.flatMap(f => f(t))], run: async rest => { if (!rest[0]) die('Usage: herald cancel <id>'); const r = await api(`/api/cli/tasks/${encodeURIComponent(rest[0])}/cancel`, {method: 'POST', body: {}}); console.log(STATUS[r.status] || r.status); }};

const FILES_HELP = t => [
 'Usage: herald files | put | get | rm ...', '',
 'Your workspace on the Herald server: uploads, and results Herald left for you. For small files only.', '',
 '  herald files [dir] [--json]                  list (default: the top)',
 '  herald put <file|folder>... [-d dir] [-j N]  upload (default dir: uploads; up to 500 MB per file); resumable, SHA-256 checked',
 ...cliExtras.putTargets.map(p => p.help),
 '  herald get <path> [-o local-file] [--sha256] download (resumable: rerun to continue; --sha256 prints checksum)',
 '  herald rm [-r] <path>...                     delete files or folders [destructive]', '',
 ...(cliExtras.filesHelp.length ? cliExtras.filesHelp : ['Big data (weights, datasets): keep it on your own server or behind a direct download link.'])];
commands.files = {group: 'files', summary: 'List your workspace (uploads, results from Herald)', detail: FILES_HELP, run: async rest => {
 const o = parse(rest, {json: {names: ['--json'], bool: true}}, {strict: true, hint: 'files'});
 const list = await api(`/api/cli/files?path=${encodeURIComponent(o._[0] || '')}`);
 if (!Array.isArray(list)) die('That is a file; download it with herald get');
 if (o.json) { console.log(JSON.stringify(list, null, 2)); return; }
 if (!list.length) console.log('(empty)');
 for (const f of list) console.log(`${when(f.modified)}  ${f.size == null ? '       -' : String(f.size).padStart(8)}  ${f.name}`);
 return;
}};
commands.put = {group: 'files', summary: 'Upload files to your workspace', see: 'files', run: async rest => {
 const o = parse(rest, {dir: {names: ['-d', '--dir']}, jobs: {names: ['-j', '--jobs']}, ...Object.fromEntries(cliExtras.putTargets.map(p => [p.key, {names: p.names}]))}, {strict: true, hint: 'files'});
 if (!o._.length) die(`Usage: herald put <file-or-folder>... [-d dir] [-j N]${cliExtras.putTargets.map(p => ' ' + p.usage).join('')}`);
 // An extension's upload target: the destination is an absolute path there.
 const target = cliExtras.putTargets.find(p => o[p.key]);
 const dir = target ? '/' + (o.dir || target.defaultDir).replace(/^\/+|\/+$/g, '') : (o.dir || 'uploads').replace(/^\/?(workspace\/?)?/, '').replace(/\/+$/, '');
 const pairs = expand(o._, dir);
 const jobs = Math.max(1, Math.min(8, Number(o.jobs) || 4));
 const results = pairs.length > 1
  ? await runPool(pairs, jobs, ([local, remote]) => upload(local, remote, target ? {key: target.key, id: o[target.key]} : null, {quiet: true}))
  : await Promise.all(pairs.map(([local, remote]) => upload(local, remote, target ? {key: target.key, id: o[target.key]} : null)));
 for (const u of results) console.log(`${u.path}  ${human(u.size)}  sha256 ${u.sha256}${u.resumed ? '  (resumed)' : ''}`);
 return;
}};
commands.rm = {group: 'files', summary: 'Delete workspace files [destructive]', see: 'files', run: async rest => {
 const o = parse(rest, {rec: {names: ['-r', '-rf', '--recursive'], bool: true}}, {strict: true, hint: 'files'});
 if (!o._.length) die('Usage: herald rm [-r] <path>...');
 for (const p of o._) { const r = await api(`/api/cli/files?path=${encodeURIComponent(p)}${o.rec ? '&recursive=1' : ''}`, {method: 'DELETE'}); console.log(`Removed ${r.removed}`); }
 return;
}};
commands.get = {group: 'files', summary: 'Download a workspace file (resumable)', see: 'files', run: async rest => {
 const o = parse(rest, {out: {names: ['-o', '--output']}, sha: {names: ['--sha256'], bool: true}}, {strict: true, hint: 'files'});
 if (!o._[0]) die('Usage: herald get <path> [-o local-file] [--sha256]');
 const out = o.out || basename(o._[0]), part = out + '.part';
 const have = existsSync(part) ? statSync(part).size : 0;
 const headers = {authorization: `Bearer ${cfg.key}`, ...(have ? {range: `bytes=${have}-`} : {})};
 let r; for (let i = 1; ; i++) { try { r = await fetch(`${server()}/api/cli/files?path=${encodeURIComponent(o._[0])}`, {headers, redirect: 'error'}); break; } catch (e) { if (i >= 5) die(`Cannot reach Herald: ${e.cause?.code || e.message}`); await sleep(2000 * i); } }
 if (!r.ok) { const d = await r.json().catch(() => ({})); die(`Herald: ${d.error || r.status}`); }
 if ((r.headers.get('content-type') || '').includes('json')) die('That is a directory; list it with herald files');
 const resumed = r.status === 206, total = Number(r.headers.get('content-length') || 0) + (resumed ? have : 0);
 let got = resumed ? have : 0; const tty = process.stderr.isTTY, body = Readable.fromWeb(r.body);
 body.on('data', d => { got += d.length; if (tty) process.stderr.write(`\r\x1b[K${basename(out)}  ${human(got)} / ${human(total)}`); });
 try { await pipeline(body, createWriteStream(part, {flags: resumed ? 'a' : 'w'})); }
 catch (e) { if (tty) process.stderr.write('\n'); die(`Download interrupted (${e.code || e.message}); run the same command again to resume`); }
 if (tty) process.stderr.write('\r\x1b[K');
 renameSync(part, out);
 const digest = o.sha ? `  sha256 ${await sha256Of(out)}` : '';
 console.log(`Saved: ${out} (${human(statSync(out).size)}${resumed ? ', resumed' : ''})${digest}`);
 return;
}};

/** Usage flags contributed by account-management extensions. */
const adminUsage = () => cliExtras.adminOptions.map(a => ' ' + a.usage).join('');
commands.admin = {owner: true, group: 'account', summary: 'Accounts, tiers and keys', detail: () => [
 'Usage: herald admin <users|add|approve|set|revoke|key|unkey> ...', '',
 `Tiers: owner (everything) · friend (${tierCan('friend', 'asks')}) · visitor (asks only, small attachments)`, '',
 '  herald admin users                                   every account with its tier, status and limits',
 `  herald admin add <name> [--role friend|visitor]${adminUsage()} [--daily N]   new account and key (default: friend)`,
 `  herald admin approve <user> [--role ...]${adminUsage()} [--daily N]           Feishu sign-ups wait as visitors`,
 `  herald admin set <user> [--role ...]${adminUsage()} [--daily N] [--note text]`,
 '  herald admin revoke <user>                           disable the account and all its keys [destructive]',
 '  herald admin key <user> [--label label]  |  herald admin unkey <key-prefix>', '',
 ...cliExtras.adminOptions.map(a => a.help),
 '  --daily N   requests per day (default 100 for friends, 20 for visitors)'], run: async rest => {
 const [sub, ...args] = rest;
 const num = v => v === undefined ? undefined : Number(v);
 const o = parse(args, {...Object.fromEntries(cliExtras.adminOptions.map(a => [a.key, {names: a.names}])), daily: {names: ['--daily']}, note: {names: ['--note']}, label: {names: ['--label']}, role: {names: ['--role']}});
 const extra = () => Object.fromEntries(cliExtras.adminOptions.map(a => [a.key, num(o[a.key])]));
 if (o.role !== undefined && !['friend', 'visitor'].includes(o.role)) die('--role is friend or visitor');
 const user = o._[0];
 if (sub === 'users') {
  const list = await api('/api/cli/admin/users');
  for (const u of list) console.log(`${u.id.padEnd(10)} ${u.name.padEnd(12)} ${(TIER_NAME[tierOf(u.role)] || u.role).padEnd(7)} ${u.role === 'owner' ? 'active ' : u.status.padEnd(7)}${cliExtras.adminOptions.map(a => '  ' + a.column(u)).join('')}  ${u.daily}/day  ${u.feishu ? 'feishu' : 'key'}  keys: ${u.keys.map(k => k.prefix).join(',') || '-'}${u.note ? '  ' + u.note : ''}`);
 } else if (sub === 'add') {
  if (!user) die(`Usage: herald admin add <name> [--role friend|visitor]${adminUsage()} [--daily requests/day]`);
  const r = await api('/api/cli/admin/users', {method: 'POST', body: {name: user, role: o.role, ...extra(), daily: num(o.daily), note: o.note}});
  console.log(`Created ${r.name} (${r.id}, ${o.role || 'friend'}). Send them these two lines (the key is shown only once):\n\ncurl -fsSL ${server()}/cli/install.sh | sh\nherald login --key ${r.key}`);
 } else if (sub === 'approve' || sub === 'set') {
  if (!user) die(`Usage: herald admin ${sub} <user> [--role friend|visitor]${adminUsage()} [--daily N]`);
  const r = await api(`/api/cli/admin/users/${encodeURIComponent(user)}`, {method: 'PATCH', body: {status: sub === 'approve' ? 'active' : undefined, role: o.role, ...extra(), daily: num(o.daily), note: o.note}});
  console.log(`${r.id}: ${r.status}, ${r.role}${sub === 'approve' ? ' (they just run herald login again)' : ''}`);
 } else if (sub === 'revoke') {
  if (!user) die('Usage: herald admin revoke <user>');
  const r = await api(`/api/cli/admin/users/${encodeURIComponent(user)}`, {method: 'PATCH', body: {status: 'revoked'}});
  console.log(`${r.id}: revoked, all keys invalidated`);
 } else if (sub === 'key') {
  if (!user) die('Usage: herald admin key <user> [--label label]');
  const r = await api('/api/cli/admin/keys', {method: 'POST', body: {user, label: o.label}});
  console.log(`New key for ${r.user} (shown only once): ${r.key}`);
 } else if (sub === 'unkey') {
  if (!user) die('Usage: herald admin unkey <key-prefix>');
  const r = await api(`/api/cli/admin/keys/${encodeURIComponent(user)}`, {method: 'DELETE'});
  console.log(r.deleted ? 'Key invalidated' : 'No such key');
 } else die('Admin commands: users, add, approve, set, revoke, key, unkey');
 return;
}};

commands.secret = {owner: true, group: 'account', summary: 'API keys Herald keeps (sealed) for its extensions', detail: () => [
 'Usage: pbpaste | herald secret set <name> [field]   store or replace (value from stdin)', '       herald secret list                   names and fields', '       herald secret rm <name>'], run: async rest => {
 const [sub = 'list', name, field] = rest;
 if (sub === 'list') { const l = await api('/api/cli/secrets'); for (const s of l) console.log(`${s.name.padEnd(20)} ${s.fields.map(f => `${f.key}${f.saved ? '' : ' (empty)'}`).join(', ')}`); if (!l.length) console.log('No secrets stored'); return; }
 if (!name || !['set', 'rm'].includes(sub)) die('Usage: pbpaste | herald secret set <name>  |  herald secret list  |  herald secret rm <name>');
 if (sub === 'rm') { await api(`/api/cli/secrets/${encodeURIComponent(name)}`, {method: 'DELETE'}); console.log(`Removed ${name}`); return; }
 const value = (await readStdin()).trim();
 if (!value) die('Nothing on stdin. Copy the key, then: pbpaste | herald secret set ' + name);
 const r = await api('/api/cli/secrets', {method: 'POST', body: {name, field, value}});
 console.log(`Stored ${r.name}${r.missing.length ? ` (still empty: ${r.missing.join(', ')})` : ''}`);
}};
commands.version = {tier: 'visitor', group: 'account', summary: 'CLI version and release date', run: async () => console.log(VERSION_LABEL)};
commands.changelog = {tier: 'visitor', group: 'account', summary: 'What changed in each CLI release', detail: () => [
 'Usage: herald changelog [--all]', '', 'The latest releases (all of them with --all). Also on the web: ' + releaseServer + '/cli'],
 run: async rest => { console.log(await changelogText(rest.includes('--all') ? '' : 'latest')); }};
commands.help = {tier: 'visitor', group: 'account', summary: 'This index; herald help <command> for one command', run: async rest => {
 // Help shows what this account's tier can use; the owner may have changed the tier since sign-in, so ask again.
 if (!rest[0]) { console.log(helpText(cfg.role)); return; }
 const h = commandHelp(rest[0], cfg.role);
 if (h) { console.log(h); return; }
 const s = suggest(rest[0]); die(`No help for ${rest[0]}.${s ? ` Did you mean ${s}?` : ''} Run herald help for every command.`, 2);
}};

const ALIASES = {'--version': 'version', '-v': 'version', '--help': 'help', '-h': 'help'};
const chosen = cmd === undefined ? 'help' : ALIASES[cmd] || cmd;

async function loadClient() {
 // Login, logout, version and changelog must work without fetching extension scripts.
 if (!cfg.key || ['login', 'logout', 'version', 'changelog'].includes(chosen)) return;
 const trusted = selected === releaseServer;
 let me;
 let cached = null;
 const keyHash = trusted ? createHash('sha256').update(cfg.key).digest('hex') : '';
 if (trusted) {
  try {
   const c = JSON.parse(readFileSync(CLIENT_CACHE, 'utf8'));
   if (c?.keyHash === keyHash && c?.server === selected && c?.etag && c?.me) cached = c;
  } catch {}
 }
 try {
  if (trusted) {
   const res = await api('/api/cli/client', {
    throws: true,
    allow304: !!cached,
    returnMeta: true,
    headers: cached ? {'if-none-match': cached.etag} : undefined,
   });
   if (res.status === 304 && cached) {
    me = cached.me;
   } else {
    me = res.data;
    if (res.etag) {
     try {
      mkdirSync(CONFIG_DIR, {recursive: true, mode: 0o700});
      writeFileSync(CLIENT_CACHE, JSON.stringify({keyHash, server: selected, etag: res.etag, me}), {mode: 0o600});
     } catch {}
    }
   }
  } else {
   me = await api('/api/cli/me', {throws: true});
  }
 } catch (error) {
  // Forget the key only when Herald itself says it is gone (a gateway page or a pending account keeps it).
  if (error.fromHerald && (error.code === 401 || error.code === 403 && /disabled/i.test(error.message))) {
   forgetAccount();
   save(cfg);
   if (chosen === 'help') return;
  }
  die(error.message, error.code === 401 ? 3 : 1);
 }
 if (cfg.id && cfg.id !== me.id) { delete cfg.lastTask; delete cfg.cursors; }
 if (cfg.id !== me.id || cfg.role !== me.role || cfg.name !== me.name || !cfg.keyServer) {
  Object.assign(cfg, {id: me.id, role: me.role, name: me.name, keyServer: selected});
  save(cfg);
 }
 if (!trusted || !me.scripts?.length) return;
 const context = {commands, helpTopics, cliExtras, whoamiParts, api, die, parse, human, sha256Of, upload, follow, server, cfg, sleep,
  save, readStdin, short, when, at, only, join, basename, readFileSync, writeFileSync, existsSync, statSync, mkdirSync,
  createHash, spawn, unlinkSync, createWriteStream, renameSync, Readable, pipeline};
 // Approved deployment extensions run with the same local rights as the installed CLI, in memory for this command.
 const regs = await Promise.all(me.scripts.map(async script => {
  const module = 'export default function register({' + Object.keys(context).join(',') + '}) {\n' + script + '\n}';
  const {default: register} = await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'));
  return register;
 }));
 for (const register of regs) register(context);
}
if (HELP_DUMP) {
 // The page shows a friend's view: their extension scripts, registered as loadClient would, then every help text.
 const scripts = JSON.parse(readFileSync(HELP_DUMP, 'utf8'));
 const context = {commands, helpTopics, cliExtras, whoamiParts, api, die, parse, human, sha256Of, upload, follow, server, cfg, sleep,
  save, readStdin, short, when, at, only, join, basename, readFileSync, writeFileSync, existsSync, statSync, mkdirSync,
  createHash, spawn, unlinkSync, createWriteStream, renameSync, Readable, pipeline};
 for (const script of scripts) {
  const module = 'export default function register({' + Object.keys(context).join(',') + '}) {\n' + script + '\n}';
  (await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'))).default(context);
 }
 const tier = 'friend', list = Object.entries(commands).filter(([, c]) => !c.hidden && visible(c, tier) && (c.group || c.help || c.summary));
 const groups = groupList().map(([g, title]) => ({title, commands: list.filter(([, c]) => (c.group || 'more') === g)
  .sort(([, x], [, y]) => (x.order || 0) - (y.order || 0)).map(([name, c]) => ({name, summary: summaryOf(c), help: commandHelp(name, tier)}))})).filter(g => g.commands.length);
 const topics = Object.entries(helpTopics).filter(([, t]) => rank(tier) >= rank(t.tier || 'visitor')).map(([name, t]) => ({name, summary: t.summary, help: commandHelp(name, tier)}));
 console.log(JSON.stringify({version: VERSION, released: RELEASED, zone: RELEASE_ZONE, tagline: cliExtras.taglines, examples: cliExtras.examples, groups, topics}));
 process.exit(0);
}
await loadClient();
// After an update: what changed since the version this computer last ran (nothing the first time; then once per update).
if (!['logout', 'changelog'].includes(chosen) && cfg.seenVersion !== VERSION) {
 const from = cfg.seenVersion;
 cfg.seenVersion = VERSION; save(cfg);
 if (from) { const t = await changelogText(from).catch(() => ''); if (t.trim()) console.error(t.trim() + '\n'); }
}
if (!Object.hasOwn(commands, chosen)) {
 if (cfg.key && selected !== releaseServer) die('Extension commands require a CLI installed from the selected server.', 2);
 const g = suggest(cmd); die(`Unknown command: ${cmd}${g ? `. Did you mean herald ${g}?` : ''}\nRun herald help for every command.`, 2); }
// herald <command> --help: the command's help page. (An extension command may still pass --help on to its server.)
if (chosen !== 'help' && (rest[0] === '--help' || rest[0] === '-h')) { console.log(commandHelp(chosen, cfg.role)); process.exit(0); }
const need = commandTier(commands[chosen]);
if (cfg.key && rank(tierOf(cfg.role)) < rank(need)) {
 die(`herald ${chosen} needs a${need === 'owner' ? 'n owner' : ' friend'} account; yours is ${TIER_NAME[tierOf(cfg.role)] || 'unknown'}${need === 'friend' ? ' (ask the owner to upgrade it)' : ''}. See herald help.`, 2);
}
await commands[chosen].run(rest);
