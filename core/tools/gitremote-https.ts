// Explicit opt-in, streaming, repo-scoped HTTP->HTTPS reverse proxy for GitHub git_remote helper jobs.
// Security & resource boundaries:
// - Disabled by default (SSH-only installations never open this listener); writes (git-receive-pack) are separately opt-in.
// - Real GitHub tokens stay on the host and never enter helper containers (not in argv, env, stdin, tmpfs, metadata, or .git/config).
// - Each helper job is issued a short-lived, single-repo ticket only after acquiring the repository lock, delivered via stdin into
//   0600 tmpfs and read through git's credential.helper pipe. Write jobs bind the exact approved target ref and expected update
//   (non-delete, single ref, expected commit/base OID, and host-side policy check) and enforce them at the proxy boundary before
//   opening upstream. Releasing, revoking, or expiring a ticket immediately aborts all in-flight upstream work.
// - Pack requests and responses stream end-to-end with backpressure (no whole-body buffering), bounded concurrency, client-disconnect
//   cancellation, and explicit cleanup of discarded responses prior to redirects or authenticated retries.
// - Public reads stay anonymous unless the upstream requires auth and the caller is permitted to read private repos.
// - Redirects are handled manually and refused if they leave the authorized upstream origin, repository, or service class.
import http from 'node:http';
import https from 'node:https';
import {Readable, Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import zlib from 'node:zlib';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import type {AddressInfo} from 'node:net';
import {profile} from '../profile.mjs';

export const DEFAULT_GITHUB_HTTPS_PORT = 2224;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 8;
const MAX_REDIRECTS = 2;
const MAX_RECEIVE_PACK_HEADER_BYTES = 64 * 1024;
const MAX_SHALLOW_LINES = 64;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/i;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID_RE = /^0+$/;
const HEAD_REF_RE = /^refs\/heads\/[\w.-]+(?:\/[\w.-]+)*$/;

/** HTTPS git fallback is strictly opt-in so SSH-only deployments never open an extra listener. */
export function isGitHttpsEnabled(
 env: NodeJS.ProcessEnv = process.env,
 prof: any = profile,
): boolean {
 const raw = String(env.HERALD_GIT_HTTPS || '').trim().toLowerCase();
 if (raw === '1' || raw === 'true') return true;
 if (raw === '0' || raw === 'false') return false;
 return prof?.github?.https === true;
}

/** HTTPS git pushes are separately opt-in so enabling read-only fallback never silently opens writes. */
export function isGitHttpsPushEnabled(
 env: NodeJS.ProcessEnv = process.env,
 prof: any = profile,
): boolean {
 if (!isGitHttpsEnabled(env, prof)) return false;
 const raw = String(env.HERALD_GIT_HTTPS_PUSH || '').trim().toLowerCase();
 if (raw === '1' || raw === 'true') return true;
 if (raw === '0' || raw === 'false') return false;
 return prof?.github?.httpsPush === true;
}

export function gitHttpsPort(env: NodeJS.ProcessEnv = process.env): number {
 const raw = env.HERALD_GIT_HTTPS_PORT;
 if (!raw) return DEFAULT_GITHUB_HTTPS_PORT;
 const n = Number(raw);
 if (!Number.isInteger(n) || n < 1 || n > 65535) {
  throw new Error(`Invalid HERALD_GIT_HTTPS_PORT: ${raw}`);
 }
 return n;
}

export type ParsedGitSmartRoute = {
 repo: string; // normalized lowercase "owner/repo"
 kind: 'info-refs' | 'upload-pack' | 'receive-pack';
 write: boolean;
 upstreamPath: string; // canonical "/<owner>/<repo>.git/..."
};

/** Validates and parses a Git Smart HTTP request path + query, tagging write services explicitly. */
export function parseGitSmartPath(method: string, rawUrl: string): ParsedGitSmartRoute | null {
 const m = String(method || '').toUpperCase();
 if (m !== 'GET' && m !== 'POST') return null;
 if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || /[\s#]/.test(rawUrl) || rawUrl.length > 512) return null;
 if (rawUrl.includes('\0') || rawUrl.includes('\\') || rawUrl.includes('..') || ENCODED_TRAVERSAL.test(rawUrl)) return null;
 let parsed: URL;
 try { parsed = new URL(rawUrl, 'http://herald.local'); } catch { return null; }
 let pathname: string;
 try { pathname = decodeURIComponent(parsed.pathname); } catch { return null; }
 if (pathname.includes('\0') || pathname.includes('\\') || pathname.includes('..') || pathname.includes('//')) return null;

 // GET /<owner>/<repo>(.git)?/info/refs?service=(git-upload-pack|git-receive-pack)
 const info = pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/info\/refs$/);
 if (info) {
  if (m !== 'GET') return null;
  const keys = [...parsed.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'service') return null;
  const service = parsed.searchParams.get('service');
  if (service !== 'git-upload-pack' && service !== 'git-receive-pack') return null;
  return {
   repo: `${info[1]}/${info[2]}`.toLowerCase(),
   kind: 'info-refs',
   write: service === 'git-receive-pack',
   upstreamPath: `/${info[1]}/${info[2]}.git/info/refs?service=${service}`,
  };
 }

 // POST /<owner>/<repo>(.git)?/(git-upload-pack|git-receive-pack)
 const rpc = pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/(git-upload-pack|git-receive-pack)$/);
 if (rpc) {
  if (m !== 'POST' || parsed.search) return null;
  const isWrite = rpc[3] === 'git-receive-pack';
  return {
   repo: `${rpc[1]}/${rpc[2]}`.toLowerCase(),
   kind: isWrite ? 'receive-pack' : 'upload-pack',
   write: isWrite,
   upstreamPath: `/${rpc[1]}/${rpc[2]}.git/${rpc[3]}`,
  };
 }
 return null;
}

export type HttpsWriteUpdate = {
 oldOid: string;
 newOid: string;
 ref: string;
};

export type HttpsWriteConstraint = {
 /** Exact canonical branch ref authorized for this write job (e.g. "refs/heads/feat/x"). */
 ref: string;
 /** Exact commit OID expected for the update (40 or 64 lowercase hex, non-zero). */
 expectedNewOid?: string;
 /** Optional exact remote OID expected before the update (40 or 64 lowercase hex, all zeros for branch creation). */
 expectedOldOid?: string;
 /** Optional host-side verification hook invoked after parsing the single receive-pack command, before opening upstream. */
 verifyUpdate?: (update: HttpsWriteUpdate) => boolean | Promise<boolean>;
};

export type HttpsJobSpec = {
 repo: string; // "owner/repo"
 canUseAuth: boolean;
 githubToken: string | null;
 ttlMs: number;
 write?: HttpsWriteConstraint;
 authorized?: () => boolean;
};

type ActiveJob = {
 tokenBuf: Buffer;
 repo: string;
 canUseAuth: boolean;
 githubToken: string | null;
 write?: HttpsWriteConstraint;
 advertisedOldOid?: string;
 writeConsumed?: boolean;
 authenticated: boolean;
 expiresAt: number;
 expiryTimer: NodeJS.Timeout;
 monitor?: NodeJS.Timeout;
 current: () => boolean;
 controllers: Set<AbortController>;
};

export type GitHttpsProxyHandle = {
 readonly host: string;
 readonly port: number;
 registerJob(spec: HttpsJobSpec): {jobToken: string; release: () => void};
 activeJobCount(): number;
 inFlightCount(): number;
 close(): Promise<void>;
};

export type GitHttpsProxyOptions = {
 host: string;
 port: number;
 upstreamBase?: string; // defaults to 'https://github.com' (injectable for local fixture tests)
 maxConcurrent?: number;
 onError?: (err: Error) => void;
};

function extractJobToken(authHeader: string | undefined): Buffer | null {
 if (!authHeader) return null;
 const match = String(authHeader).match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
 if (!match) return null;
 let decoded: string;
 try { decoded = Buffer.from(match[1], 'base64').toString('utf8'); } catch { return null; }
 const idx = decoded.indexOf(':');
 if (idx < 0) return null;
 const user = decoded.slice(0, idx);
 const pass = decoded.slice(idx + 1);
 if (user !== 'x-herald-job' || !pass) return null;
 return Buffer.from(pass, 'utf8');
}

function buildGithubAuthHeader(token: string): string {
 return 'Basic ' + Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
}

function sanitizeUpstreamHeaders(
 req: http.IncomingMessage,
 method: string,
 expectedWrite: boolean,
 authHeader: string | null,
): Record<string, string> {
 const out: Record<string, string> = {
  'user-agent': String(req.headers['user-agent'] || 'git/herald'),
  'accept-encoding': 'identity',
 };
 const allowed: ('accept' | 'git-protocol' | 'content-type' | 'content-encoding' | 'content-length')[] = ['accept'];
 if (!expectedWrite) allowed.push('git-protocol');
 if (method === 'POST') allowed.push('content-type', 'content-encoding', 'content-length');
 for (const name of allowed) {
  const v = req.headers[name];
  if (typeof v === 'string' && v) out[name] = v;
 }
 if (authHeader) out.authorization = authHeader;
 return out;
}

/** Ensures a discarded upstream response is drained/closed so sockets are never leaked. */
function discardResponse(res: http.IncomingMessage) {
 res.resume();
 res.destroy();
}

/**
 * Resolves a redirect Location against the current upstream URL and enforces that
 * the effective destination stays on the exact upstream origin and authorized repository.
 */
function resolveAuthorizedRedirect(
 currentUrl: URL,
 location: string,
 upstreamOrigin: string,
 authorizedRepo: string,
 method: string,
 expectedWrite: boolean,
): URL | null {
 let next: URL;
 try { next = new URL(location, currentUrl); } catch { return null; }
 if (next.origin !== upstreamOrigin) return null;
 if (next.username || next.password) return null;
 const parsed = parseGitSmartPath(method, next.pathname + next.search);
 if (!parsed) return null;
 if (parsed.repo !== authorizedRepo || parsed.write !== expectedWrite) return null;
 return next;
}

type ParsedReceivePackHeader =
 | {status: 'need-more'}
 | {status: 'invalid'; reason: string}
 | {status: 'done'; command: HttpsWriteUpdate};

/**
 * Parses the Git Smart HTTP receive-pack pkt-line command section up to the `0000` flush packet.
 * Allows up to MAX_SHALLOW_LINES leading `shallow <oid>` pkt-lines before enforcing strictly one
 * ref update command so packfile bytes following `0000` never need buffering.
 */
export function parseReceivePackHeader(buf: Buffer): ParsedReceivePackHeader {
 let offset = 0;
 let shallowCount = 0;
 let shallowOidLen: number | null = null;
 let command: HttpsWriteUpdate | null = null;
 while (offset < buf.length) {
  if (buf.length - offset < 4) return {status: 'need-more'};
  const lenHex = buf.subarray(offset, offset + 4).toString('ascii');
  if (!/^[0-9a-f]{4}$/.test(lenHex)) {
   return {status: 'invalid', reason: 'malformed git receive-pack pkt-line length'};
  }
  const len = parseInt(lenHex, 16);
  if (len === 0) {
   if (offset + 4 > MAX_RECEIVE_PACK_HEADER_BYTES) {
    return {status: 'invalid', reason: 'receive-pack header exceeds limit'};
   }
   if (!command) return {status: 'invalid', reason: 'empty git receive-pack command list'};
   return {status: 'done', command};
  }
  if (len < 4) {
   return {status: 'invalid', reason: 'unexpected control pkt-line in receive-pack header'};
  }
  if (offset + len > MAX_RECEIVE_PACK_HEADER_BYTES) {
   return {status: 'invalid', reason: 'receive-pack header exceeds limit'};
  }
  if (buf.length - offset < len) {
   return {status: 'need-more'};
  }
  const payload = buf.subarray(offset + 4, offset + len);
  offset += len;
  const nul = payload.indexOf(0);
  const headPart = (nul >= 0 ? payload.subarray(0, nul) : payload).toString('utf8').replace(/\n$/, '');

  if (headPart.startsWith('shallow ') || headPart === 'shallow') {
   if (command) {
    return {status: 'invalid', reason: 'shallow line is not permitted after ref update command'};
   }
   if (nul >= 0) {
    return {status: 'invalid', reason: 'invalid shallow pkt-line'};
   }
   if (shallowCount >= MAX_SHALLOW_LINES) {
    return {status: 'invalid', reason: 'too many shallow pkt-lines in receive-pack header'};
   }
   const sp = headPart.split(' ');
   if (sp.length !== 2 || sp[0] !== 'shallow' || !OID_RE.test(sp[1]) || ZERO_OID_RE.test(sp[1])) {
    return {status: 'invalid', reason: 'invalid object id in shallow pkt-line'};
   }
   if (shallowOidLen !== null && sp[1].length !== shallowOidLen) {
    return {status: 'invalid', reason: 'inconsistent object id length in shallow pkt-line'};
   }
   shallowOidLen = sp[1].length;
   shallowCount++;
   continue;
  }

  if (command) {
   return {status: 'invalid', reason: 'multiple ref updates are not permitted'};
  }
  const parts = headPart.split(' ');
  if (parts.length !== 3) {
   return {status: 'invalid', reason: 'invalid receive-pack command line'};
  }
  const [oldOid, newOid, ref] = parts;
  if (!OID_RE.test(oldOid) || !OID_RE.test(newOid) || oldOid.length !== newOid.length) {
   return {status: 'invalid', reason: 'invalid object id in receive-pack command'};
  }
  if (shallowOidLen !== null && oldOid.length !== shallowOidLen) {
   return {status: 'invalid', reason: 'object id length mismatch with shallow pkt-line'};
  }
  if (!ref || /[\x00-\x1f\x7f ]/.test(ref)) {
   return {status: 'invalid', reason: 'invalid ref name in receive-pack command'};
  }
  command = {oldOid, newOid, ref};
 }
 return {status: 'need-more'};
}

async function* replayPrefixAndRest(
 prefixChunks: Buffer[],
 req: http.IncomingMessage,
 reqEnded: boolean,
): AsyncGenerator<Buffer> {
 for (const chunk of prefixChunks) yield chunk;
 if (!reqEnded && !req.readableEnded) {
  for await (const chunk of req) {
   yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
 }
}

/**
 * Reads only the bounded pkt-line header from a POST /git-receive-pack request (raw or gzipped),
 * validates that it contains exactly one ref-update command, and returns a streaming Readable
 * that replays the raw prefix chunks followed by the live request body with full backpressure.
 */
function inspectReceivePackRequest(
 req: http.IncomingMessage,
 isGzip: boolean,
 signal: AbortSignal,
): Promise<{ok: true; command: HttpsWriteUpdate; bodyStream: Readable} | {ok: false; reason: string}> {
 return new Promise((resolve, reject) => {
  if (signal.aborted) {
   reject(Object.assign(new Error('Receive-pack inspection aborted'), {code: 'ABORT_ERR'}));
   return;
  }
  const rawChunks: Buffer[] = [];
  let rawBytes = 0;
  let plainBuf: Buffer = Buffer.alloc(0);
  let reqEnded = false;
  let settled = false;
  const gunzip = isGzip ? zlib.createGunzip({chunkSize: 4096}) : null;
  const maxPlainCapture = MAX_RECEIVE_PACK_HEADER_BYTES + 1;

  const cleanup = () => {
   req.removeListener('data', onData);
   req.removeListener('end', onEnd);
   req.removeListener('error', onErr);
   req.removeListener('aborted', onAbort);
   signal.removeEventListener('abort', onAbort);
   if (gunzip) {
    gunzip.removeAllListeners();
    gunzip.destroy();
   }
  };

  const finishDeny = (reason: string) => {
   if (settled) return;
   settled = true;
   req.pause();
   cleanup();
   resolve({ok: false, reason});
  };

  const finishAbort = (err?: any) => {
   if (settled) return;
   settled = true;
   req.pause();
   cleanup();
   reject(err || Object.assign(new Error('Receive-pack inspection aborted'), {code: 'ABORT_ERR'}));
  };

  const appendPlain = (chunk: Buffer) => {
   if (plainBuf.length >= maxPlainCapture) return;
   const room = maxPlainCapture - plainBuf.length;
   const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
   plainBuf = plainBuf.length ? Buffer.concat([plainBuf, slice]) : slice;
  };

  const checkPlain = (eof: boolean) => {
   if (settled) return;
   // Always parse before applying the size limit so a legitimate first chunk >64 KiB containing
   // a small pkt-line header immediately followed by packfile bytes succeeds without false 403s.
   const parsed = parseReceivePackHeader(plainBuf);
   if (parsed.status === 'invalid') {
    finishDeny(parsed.reason);
    return;
   }
   if (parsed.status === 'done') {
    settled = true;
    req.pause();
    cleanup();
    const bodyStream = Readable.from(replayPrefixAndRest(rawChunks, req, reqEnded));
    resolve({ok: true, command: parsed.command, bodyStream});
    return;
   }
   if (plainBuf.length > MAX_RECEIVE_PACK_HEADER_BYTES) {
    finishDeny('receive-pack header exceeds limit');
    return;
   }
   if (eof) {
    finishDeny('incomplete git receive-pack header');
   }
  };

  if (gunzip) {
   gunzip.on('data', (chunk: Buffer) => {
    if (settled) return;
    appendPlain(chunk);
    checkPlain(false);
   });
   gunzip.on('error', () => finishDeny('invalid gzipped receive-pack stream'));
   gunzip.on('end', () => checkPlain(true));
  }

  const onData = (chunk: Buffer | string) => {
   if (settled) return;
   const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
   rawChunks.push(buf);
   rawBytes += buf.length;
   if (gunzip) {
    req.pause();
    gunzip.write(buf);
    gunzip.flush(zlib.constants.Z_SYNC_FLUSH, () => {
     if (settled) return;
     if (rawBytes > MAX_RECEIVE_PACK_HEADER_BYTES) {
      finishDeny('receive-pack header exceeds limit');
      return;
     }
     if (!reqEnded) req.resume();
    });
   } else {
    appendPlain(buf);
    checkPlain(false);
    if (!settled && rawBytes > MAX_RECEIVE_PACK_HEADER_BYTES) {
     finishDeny('receive-pack header exceeds limit');
    }
   }
  };

  const onEnd = () => {
   reqEnded = true;
   if (settled) return;
   if (gunzip) gunzip.end();
   else checkPlain(true);
  };

  const onErr = (err: any) => finishAbort(err);
  const onAbort = () => finishAbort();

  req.on('data', onData);
  req.on('end', onEnd);
  req.on('error', onErr);
  req.once('aborted', onAbort);
  signal.addEventListener('abort', onAbort, {once: true});
 });
}

/**
 * Streaming Transform observer for GET /info/refs?service=git-receive-pack responses.
 * Passes all bytes through unmodified while capturing the upstream-advertised OID for `targetRef`
 * (or zero-OID when the ref does not exist yet on remote).
 */
function createRefAdvertisementObserver(
 targetRef: string,
 onComplete: (advertisedOid: string | null) => void,
): Transform {
 let pending: Buffer = Buffer.alloc(0);
 let malformed = false;
 let sawService = false;
 let flushCount = 0;
 let oidLen = 40;
 let matchedOid: string | null = null;
 let completed = false;

 const consumePending = () => {
  let offset = 0;
  while (!malformed && pending.length - offset >= 4) {
   const lenHex = pending.subarray(offset, offset + 4).toString('ascii');
   if (!/^[0-9a-f]{4}$/.test(lenHex)) {
    malformed = true;
    break;
   }
   const len = parseInt(lenHex, 16);
   if (len === 0) {
    flushCount++;
    offset += 4;
    continue;
   }
   if (len < 4) {
    malformed = true;
    break;
   }
   if (pending.length - offset < len) break;
   const payload = pending.subarray(offset + 4, offset + len);
   offset += len;
   const nul = payload.indexOf(0);
   const line = (nul >= 0 ? payload.subarray(0, nul) : payload).toString('utf8').replace(/\n$/, '');
   if (line === '# service=git-receive-pack') {
    sawService = true;
    continue;
   }
   const sp = line.indexOf(' ');
   if (sp > 0) {
    const oid = line.slice(0, sp);
    const ref = line.slice(sp + 1);
    if (OID_RE.test(oid)) {
     oidLen = oid.length;
     if (ref === targetRef) matchedOid = oid;
    }
   }
  }
  pending = offset > 0 ? pending.subarray(offset) : pending;
  if (pending.length > MAX_RECEIVE_PACK_HEADER_BYTES) {
   malformed = true;
   pending = Buffer.alloc(0);
  }
 };

 return new Transform({
  transform(chunk, _encoding, cb) {
   const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
   if (completed && buf.length > 0) {
    malformed = true;
    onComplete(null);
   } else if (!malformed) {
    pending = pending.length ? Buffer.concat([pending, buf]) : buf;
    consumePending();
    // Record advertised OID BEFORE forwarding the final flush-pkt chunk so a fast client
    // starting POST /git-receive-pack immediately after seeing 0000 never races _flush().
    if (!malformed && sawService && flushCount >= 2 && pending.length === 0) {
     completed = true;
     onComplete(matchedOid ?? '0'.repeat(oidLen));
    }
   }
   cb(null, chunk);
  },
  flush(cb) {
   if (!completed || malformed || pending.length !== 0) {
    onComplete(null);
   }
   cb();
  },
 });
}

/**
 * Issues a single streaming HTTP/HTTPS request to upstream.
 * For POST, pipes `clientReq` directly to `upReq` with backpressure (no whole-body buffering).
 * Cancels both `upReq` and `upRes` immediately if `signal` aborts.
 */
function openUpstreamStream(
 target: URL,
 method: string,
 headers: Record<string, string>,
 bodyStream: Readable | null,
 signal: AbortSignal,
): Promise<{upReq: http.ClientRequest; upRes: http.IncomingMessage}> {
 return new Promise((resolve, reject) => {
  if (signal.aborted) {
   bodyStream?.destroy();
   reject(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
   return;
  }
  const mod = target.protocol === 'https:' ? https : http;
  let settled = false;
  const finishErr = (err: any) => {
   if (settled) return;
   settled = true;
   signal.removeEventListener('abort', onAbort);
   reject(err);
  };
  const upReq = mod.request(target, {method, headers, timeout: 120_000}, upRes => {
   if (settled) {
    discardResponse(upRes);
    return;
   }
   settled = true;
   if (signal.aborted) {
    discardResponse(upRes);
    reject(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
    return;
   }
   const onAbortAfterResp = () => {
    upRes.destroy();
    upReq.destroy();
    bodyStream?.destroy();
   };
   signal.addEventListener('abort', onAbortAfterResp, {once: true});
   upRes.once('close', () => {
    signal.removeEventListener('abort', onAbortAfterResp);
    signal.removeEventListener('abort', onAbort);
   });
   resolve({upReq, upRes});
  });

  const onAbort = () => {
   bodyStream?.destroy();
   upReq.destroy(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
   finishErr(Object.assign(new Error('Upstream request aborted'), {code: 'ABORT_ERR'}));
  };
  signal.addEventListener('abort', onAbort, {once: true});

  upReq.on('timeout', () => {
   bodyStream?.destroy();
   upReq.destroy(new Error('Upstream request timed out'));
  });
  upReq.on('error', finishErr);

  if (bodyStream && method === 'POST') {
   void pipeline(bodyStream, upReq).catch(err => {
    // Request stream abort/close cancels the upstream request without unhandled rejection.
    upReq.destroy();
    finishErr(err);
   });
  } else {
   upReq.end();
  }
 });
}

async function openUpstreamBound(
 initialUrl: URL,
 upstreamOrigin: string,
 authorizedRepo: string,
 method: string,
 expectedWrite: boolean,
 req: http.IncomingMessage,
 bodyStream: Readable | null,
 authHeader: string | null,
 signal: AbortSignal,
 current: () => boolean,
): Promise<{upReq: http.ClientRequest; upRes: http.IncomingMessage} | {denied: string}> {
 let target = initialUrl;
 for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
  if (!current()) return {denied: 'Git authorization expired'};
  const {upReq, upRes} = await openUpstreamStream(
   target,
   method,
   sanitizeUpstreamHeaders(req, method, expectedWrite, authHeader),
   method === 'POST' ? bodyStream : null,
   signal,
  );
  const status = upRes.statusCode || 502;
  if (!REDIRECT_STATUSES.has(status)) return {upReq, upRes};

  const loc = typeof upRes.headers.location === 'string' ? upRes.headers.location : null;
  discardResponse(upRes);
  upReq.destroy();
  // POST streams cannot be replayed after redirecting; only GET info/refs may follow canonical same-repo redirects.
  if (method !== 'GET' || !loc || hop === MAX_REDIRECTS) {
   return {denied: 'Upstream redirect outside authorized repository scope'};
  }
  const next = resolveAuthorizedRedirect(target, loc, upstreamOrigin, authorizedRepo, method, expectedWrite);
  if (!next) {
   return {denied: 'Upstream redirect outside authorized repository scope'};
  }
  target = next;
 }
 return {denied: 'Too many redirects'};
}

/** Starts the streaming repo-scoped Git HTTPS reverse proxy. Rejects on bind/listen failure. */
export async function startGitHttpsProxy(opts: GitHttpsProxyOptions): Promise<GitHttpsProxyHandle> {
 const upstreamUrl = new URL(opts.upstreamBase || 'https://github.com');
 const upstreamOrigin = upstreamUrl.origin;
 const maxConcurrent = opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
 if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw Error('Invalid Git concurrency limit');
 const jobs = new Map<string, ActiveJob>();
 let inFlight = 0;

 const revokeJob = (jobToken: string) => {
  const job = jobs.get(jobToken);
  if (!job) return;
  jobs.delete(jobToken);
  clearTimeout(job.expiryTimer);
  clearInterval(job.monitor);
  for (const ac of job.controllers) {
   try { ac.abort(); } catch {}
  }
  job.controllers.clear();
 };

 const lookupJob = (candidate: Buffer): ActiveJob | null => {
  const nowMs = Date.now();
  for (const [id, job] of jobs) {
   if (job.expiresAt <= nowMs) {
    revokeJob(id);
    continue;
   }
   if (job.tokenBuf.length === candidate.length && timingSafeEqual(job.tokenBuf, candidate)) {
    return job.current() ? job : null;
   }
  }
  return null;
 };

 const server = http.createServer(async (req, res) => {
  const onEarlyReqError = () => {};
  req.on('error', onEarlyReqError);
  req.once('close', () => req.removeListener('error', onEarlyReqError));

  let postBodyStream: Readable | null = null;
  const closeReject = (status: number, reason: string, extraHeaders?: Record<string, string>) => {
   if (postBodyStream && postBodyStream !== req) {
    postBodyStream.destroy();
    postBodyStream = null;
   }
   req.pause();
   if (!res.headersSent && !res.destroyed) {
    res.writeHead(status, {'content-type': 'text/plain', 'connection': 'close', ...extraHeaders});
    res.end(reason + '\n', () => {
     if (!req.readableEnded && !req.destroyed) req.destroy();
    });
   } else if (!req.readableEnded && !req.destroyed) {
    req.destroy();
   }
  };

  const rawAuth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
  if (!rawAuth) {
   res.writeHead(401, {'www-authenticate': 'Basic realm="herald-git"', 'content-type': 'text/plain'});
   res.end('helper job credentials required\n');
   return;
  }
  const cand = extractJobToken(rawAuth);
  const job = cand ? lookupJob(cand) : null;
  if (!job) {
   closeReject(403, 'invalid or expired helper job credential');
   return;
  }

  const method = String(req.method || 'GET').toUpperCase();
  const parsed = parseGitSmartPath(method, String(req.url || ''));
  if (!parsed) {
   closeReject(403, 'unsupported git endpoint');
   return;
  }
  if (parsed.repo !== job.repo) {
   closeReject(403, 'repository outside authorized job scope');
   return;
  }
  if (parsed.write && !job.write) {
   closeReject(403, 'write operation not permitted for this job');
   return;
  }
  if (!parsed.write && job.write) {
   closeReject(403, 'read operation not permitted for write-scoped job');
   return;
  }

  if (inFlight >= maxConcurrent) {
   closeReject(503, 'too many concurrent git proxy requests', {'retry-after': '1'});
   return;
  }

  inFlight++;
  const ac = new AbortController();
  job.controllers.add(ac);

  // Revocation must close the downstream socket even before upstream headers exist.
  const cancelResponse = () => { if (!res.destroyed) res.destroy(); };
  ac.signal.addEventListener('abort', cancelResponse, {once: true});
  const abortOnDisconnect = () => {
   if (!res.writableEnded) ac.abort();
  };
  const onReqError = () => ac.abort();
  req.on('error', onReqError);
  req.once('aborted', abortOnDisconnect);
  res.once('close', abortOnDisconnect);

  let activeUpReq: http.ClientRequest | null = null;
  let activeUpRes: http.IncomingMessage | null = null;
  postBodyStream = method === 'POST' ? req : null;

  try {
   const target = new URL(parsed.upstreamPath, upstreamOrigin);
   const shouldAuthFirst = parsed.write || job.authenticated;
   if (shouldAuthFirst && (!job.canUseAuth || !job.githubToken)) {
    closeReject(403, 'authenticated operation requires authorized GitHub credentials');
    return;
   }

   // Trusted-boundary enforcement for git-receive-pack writes: inspect only the bounded pkt-line command
   // header before opening upstream so unauthorized refs, extra refs, deletes, or mismatched updates are
   // refused while the packfile itself still streams end-to-end with backpressure.
   if (parsed.kind === 'receive-pack') {
    if (job.writeConsumed) {
     closeReject(403, 'write ticket already consumed');
     return;
    }
    const enc = String(req.headers['content-encoding'] || '').trim().toLowerCase();
    if (enc && enc !== 'identity' && enc !== 'gzip' && enc !== 'x-gzip') {
     closeReject(403, 'unsupported content-encoding for receive-pack');
     return;
    }
    const inspected = await inspectReceivePackRequest(req, enc === 'gzip' || enc === 'x-gzip', ac.signal);
    if (!inspected.ok) {
     if (!ac.signal.aborted) {
      closeReject(403, inspected.reason);
     }
     return;
    }
    postBodyStream = inspected.bodyStream;
    const {command} = inspected;
    const constraint = job.write!;
    const denyWrite = (reason: string) => {
     if (!ac.signal.aborted) {
      closeReject(403, reason);
     } else {
      postBodyStream?.destroy();
      postBodyStream = null;
     }
    };
    if (ZERO_OID_RE.test(command.newOid)) {
     denyWrite('ref deletion is not permitted');
     return;
    }
    if (command.ref !== constraint.ref) {
     denyWrite('target ref outside authorized write scope');
     return;
    }
    if (constraint.expectedNewOid && command.newOid !== constraint.expectedNewOid) {
     denyWrite('target commit does not match authorized update');
     return;
    }
    const expectedOldOid = constraint.expectedOldOid ?? job.advertisedOldOid;
    if (!expectedOldOid || command.oldOid !== expectedOldOid) {
     denyWrite('base commit does not match expected remote ref');
     return;
    }
    if (!job.current()) {
     denyWrite('Git authorization expired');
     return;
    }
    if (constraint.verifyUpdate) {
     let allowed = false;
     try { allowed = !!(await constraint.verifyUpdate(command)); } catch { allowed = false; }
     if (!allowed) {
      denyWrite('write update rejected by policy');
      return;
     }
    }
    if (ac.signal.aborted || !job.current()) {
     denyWrite('Git authorization expired');
     return;
    }
    if (job.writeConsumed) {
     denyWrite('write ticket already consumed');
     return;
    }
    job.writeConsumed = true;
   }

   let opened = await openUpstreamBound(
    target,
    upstreamOrigin,
    job.repo,
    method,
    parsed.write,
    req,
    postBodyStream,
    shouldAuthFirst ? buildGithubAuthHeader(job.githubToken!) : null,
    ac.signal, job.current,
   );

   if ('denied' in opened) {
    if (!ac.signal.aborted) {
     closeReject(403, opened.denied);
    } else {
     postBodyStream?.destroy();
    }
    return;
   }

   activeUpReq = opened.upReq;
   activeUpRes = opened.upRes;

   // Public reads stay anonymous: only retry GET info/refs with host token if upstream returns 401/404 and job is authorized.
   const firstStatus = activeUpRes.statusCode || 502;
   if (!shouldAuthFirst && method === 'GET' && (firstStatus === 401 || firstStatus === 404) && job.canUseAuth && job.githubToken) {
    discardResponse(activeUpRes);
    activeUpReq.destroy();
    activeUpReq = null;
    activeUpRes = null;

    job.authenticated = true;
    opened = await openUpstreamBound(
     target,
     upstreamOrigin,
     job.repo,
     method,
     parsed.write,
     req,
     null,
     buildGithubAuthHeader(job.githubToken),
     ac.signal, job.current,
    );
    if ('denied' in opened) {
     if (!ac.signal.aborted) {
      closeReject(403, opened.denied);
     }
     return;
    }
    activeUpReq = opened.upReq;
    activeUpRes = opened.upRes;
   }

   if (ac.signal.aborted) {
    discardResponse(activeUpRes);
    activeUpReq.destroy();
    return;
   }

   const respHeaders: Record<string, string> = {};
   for (const name of ['content-type', 'cache-control', 'pragma', 'expires'] as const) {
    const v = activeUpRes.headers[name];
    if (typeof v === 'string' && v) respHeaders[name] = v;
   }
   res.writeHead(activeUpRes.statusCode || 502, respHeaders);
   if (parsed.kind === 'info-refs' && parsed.write && job.write && activeUpRes.statusCode === 200) {
    const observer = createRefAdvertisementObserver(job.write.ref, oid => {
     job.advertisedOldOid = oid ?? undefined;
    });
    await pipeline(activeUpRes, observer, res);
   } else {
    await pipeline(activeUpRes, res);
   }
  } catch (err: any) {
   if (postBodyStream && postBodyStream !== req) postBodyStream.destroy();
   if (activeUpRes) discardResponse(activeUpRes);
   if (activeUpReq) activeUpReq.destroy();
   if (!ac.signal.aborted && !res.destroyed) {
    if (!res.headersSent) {
     closeReject(502, 'upstream git proxy error');
    } else {
     res.destroy();
    }
   }
  } finally {
   req.removeListener('error', onReqError);
   req.removeListener('aborted', abortOnDisconnect);
   res.removeListener('close', abortOnDisconnect);
   ac.signal.removeEventListener('abort', cancelResponse);
   job.controllers.delete(ac);
   inFlight--;
  }
 });

 // Disable Node's default 5-minute total requestTimeout so large streamed packs can run up to the job's own TTL,
 // while keeping a strict headersTimeout and per-upstream socket idle timeout.
 server.requestTimeout = 0;
 server.headersTimeout = 30_000;

 await new Promise<void>((resolve, reject) => {
  const onStartupError = (err: Error) => {
   server.removeListener('listening', onListening);
   opts.onError?.(err);
   reject(err);
  };
  const onListening = () => {
   server.removeListener('error', onStartupError);
   server.on('error', (err: Error) => opts.onError?.(err));
   resolve();
  };
  server.once('error', onStartupError);
  server.once('listening', onListening);
  server.listen(opts.port, opts.host);
 });

 const addr = server.address() as AddressInfo;
 return {
  host: opts.host,
  port: addr.port,
  registerJob(spec: HttpsJobSpec) {
   let write: HttpsWriteConstraint | undefined;
   if (spec.write) {
    const ref = String(spec.write.ref || '');
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
    if (
     !HEAD_REF_RE.test(ref) ||
     ref.includes('..') ||
     branch.split('/').some(s => !s || s.startsWith('.') || s.endsWith('.') || s.endsWith('.lock'))
    ) {
     throw new Error('Invalid authorized write ref');
    }
    const expectedNewOid = spec.write.expectedNewOid?.toLowerCase();
    if (expectedNewOid !== undefined && (!OID_RE.test(expectedNewOid) || ZERO_OID_RE.test(expectedNewOid))) {
     throw new Error('Invalid expectedNewOid for write job');
    }
    const expectedOldOid = spec.write.expectedOldOid?.toLowerCase();
    if (expectedOldOid !== undefined && !OID_RE.test(expectedOldOid)) {
     throw new Error('Invalid expectedOldOid for write job');
    }
    write = {
     ref,
     expectedNewOid,
     expectedOldOid,
     verifyUpdate: spec.write.verifyUpdate,
    };
   }
   const jobToken = randomBytes(32).toString('hex');
   const ttl = Math.max(50, spec.ttlMs);
   const expiryTimer = setTimeout(() => revokeJob(jobToken), ttl);
   expiryTimer.unref();
   const current=()=>{
    const job=jobs.get(jobToken);
    if (!job) return false;
    try {
     if (job.expiresAt>Date.now() && (!spec.authorized || spec.authorized())) return true;
    } catch { /* Fail closed if access can no longer be established. */ }
    revokeJob(jobToken);
    return false;
   };
   // A streaming exchange may outlive the worker's membership or task attempt.
   const monitor=spec.authorized ? setInterval(()=>{
    if (jobs.get(jobToken)?.controllers.size) current();
   },1000).unref() : undefined;
   jobs.set(jobToken, {
    current,monitor,
    tokenBuf: Buffer.from(jobToken, 'utf8'),
    repo: spec.repo.toLowerCase(),
    canUseAuth: spec.canUseAuth,
    githubToken: spec.githubToken,
    write,
    authenticated: false,
    expiresAt: Date.now() + ttl,
    expiryTimer,
    controllers: new Set(),
   });
   return {
    jobToken,
    release: () => revokeJob(jobToken),
   };
  },
  activeJobCount: () => jobs.size,
  inFlightCount: () => inFlight,
  close: () => new Promise<void>((resolve, reject) => {
   for (const id of [...jobs.keys()]) revokeJob(id);
   server.close(err => err ? reject(err) : resolve());
   server.closeAllConnections();
  }),
 };
}

/**
 * Builds forced GIT_CONFIG_* entries for an HTTPS helper job.
 * - Uses git's credential.helper shell pipe reading `credFile` (written via stdin into 0600 tmpfs).
 * - Never puts any secret into git argv, container env, or persistent .git/config.
 * - Disables hooks, fsmonitor, redirects, and all protocols other than the internal proxy HTTP link.
 */
export function buildHttpsGitConfig(credFile: string): [string, string][] {
 if (!/^\/[\w./-]+$/.test(credFile)) throw new Error('Invalid credential file path');
 const helper = `!f() { [ "$1" = get ] && { printf 'username=x-herald-job\\npassword='; cat '${credFile}'; printf '\\n'; }; }; f`;
 return [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', ''],
  ['protocol.allow', 'never'],
  ['protocol.http.allow', 'always'],
  ['http.followRedirects', 'false'],
  ['safe.directory', '*'],
  ['credential.helper', ''],
  ['credential.helper', helper],
  ['credential.useHttpPath', 'true'],
 ];
}

/** Redacts any accidental occurrence of tokens and normalizes internal proxy URLs back to https://github.com/. */
export function sanitizeHttpsGitOutput(
 output: string,
 proxyOrigin: string,
 secrets: (string | null | undefined)[],
): string {
 let out = output;
 for (const s of secrets) {
  if (s) out = out.split(s).join('[redacted]');
 }
 if (proxyOrigin) {
  const escaped = proxyOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  out = out.replace(new RegExp(escaped + '/', 'g'), 'https://github.com/');
 }
 return out;
}
