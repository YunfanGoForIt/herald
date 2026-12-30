// A prompt prefix belongs to the previous execution, even when the next task picks a different model.
import type {CacheTtlContext} from '../extension-types.ts';
import {extensionCacheTtlMs} from '../extension-hooks.ts';
import {executionProfile} from '../execution/profiles.ts';
import {profile} from '../profile.mjs';
import {getSetting} from '../store.ts';

export const DEFAULT_CACHE_TTL_MS = 60 * 60e3;
// Bound both the sessionRuns settings record and the transfer query's lookback.
export const MAX_CACHE_TTL_MS = 24 * DEFAULT_CACHE_TTL_MS;

export function effectiveCacheTtlMs(context: CacheTtlContext = {}): number {
 const configured = context.profileId
  ? executionProfile(context.profileId)?.cacheTtlMs
  : undefined;
 const fallback = [configured, profile.cacheTtlMs, DEFAULT_CACHE_TTL_MS]
  .find(ms => Number.isSafeInteger(ms) && ms >= 0);
 return Math.min(MAX_CACHE_TTL_MS, extensionCacheTtlMs(context, fallback));
}

export function previousRun(sessionKey: string, forkFrom?: string | null) {
 const runs = getSetting('sessionRuns', {}) || {};
 return runs[sessionKey] || (forkFrom && runs[forkFrom]) || runs[sessionKey.split('~')[0]] || null;
}

/** A task row provides the fallback for earlier services and for a pruned sessionRuns entry. */
export function cacheWindow(sessionKey: string, spaceId: string, last: any, run = previousRun(sessionKey)) {
 const context: CacheTtlContext = {
  sessionKey, spaceId, harness: run?.harness ?? last?.executor, profileId: run?.profileId ?? last?.execution_profile,
  providerId: run?.providerId ?? last?.execution_provider, role: run?.role ?? last?.execution_role,
  model: run?.model, at: run?.at ?? last?.updated,
 };
 const ttlMs = effectiveCacheTtlMs(context);
 const ageMs = Date.now() - Date.parse(context.at || '');
 return {context, ttlMs, ageMs, warm: ttlMs > 0 && ageMs < ttlMs};
}
