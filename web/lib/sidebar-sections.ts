import type { ComponentType } from 'react';
import type { AppState } from '../types';

export interface ExtensionSidebarItem {
  id: string;
  label: string;
  /** Hash route path relative to `#/` (for example `views/reading-list`). */
  path: string;
  /** Icon component (function, forwardRef, or memo) or short glyph/emoji string. */
  icon?: ComponentType<{ size?: number }> | string;
  /** Optional tooltip text; defaults to `label`. */
  title?: string;
  /** Optional positive count badge. */
  badge?: number;
}

export interface ExtensionSidebarSection {
  id: string;
  label: string;
  /** Optional sort order among extension sidebar sections (lower comes first, default 100). */
  order?: number;
  items: readonly ExtensionSidebarItem[];
}

export type ExtensionSidebarSectionProvider = (state: AppState) => readonly ExtensionSidebarSection[];

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const WHITESPACE = /\s/;
const UNSAFE_SCHEME = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const FORWARD_REF = Symbol.for('react.forward_ref');
const MEMO = Symbol.for('react.memo');

const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

/** Checks whether a value is a renderable React component (function, forwardRef, or memo). */
export function isIconComponent(v: unknown): v is ComponentType<{ size?: number }> {
  if (typeof v === 'function') return true;
  if (typeof v === 'object' && v !== null) {
    const tag = (v as { $$typeof?: unknown }).$$typeof;
    return tag === FORWARD_REF || tag === MEMO;
  }
  return false;
}

function decodeSafe(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Extracts at most one intact grapheme cluster (preserving ZWJ/flag/skin-tone emoji sequences). */
export function normalizeSidebarGlyph(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return undefined;
  if (graphemeSegmenter) {
    for (const seg of graphemeSegmenter.segment(trimmed)) {
      return seg.segment;
    }
    return undefined;
  }
  return Array.from(trimmed)[0];
}

/** Normalizes a sidebar item hash path and rejects schemes, fragments, traversal, or malformed segments. */
export function normalizeSidebarPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;

  // Allow at most one leading `#` (and optional leading `/`); reject any remaining `#` or `\`.
  const withoutHash = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (withoutHash.includes('#') || withoutHash.includes('\\')) return null;
  if (WHITESPACE.test(withoutHash)) return null;
  if (UNSAFE_SCHEME.test(withoutHash)) return null;

  const clean = withoutHash.replace(/^\/+/, '');
  if (!clean || UNSAFE_SCHEME.test(clean)) return null;

  const qParts = clean.split('?');
  if (qParts.length > 2) return null;
  const [routePart, queryPart] = qParts;
  if (!routePart) return null;

  const decodedRoute = decodeSafe(routePart);
  if (CONTROL_CHARS.test(decodedRoute) || UNSAFE_SCHEME.test(decodedRoute) || decodedRoute.includes('\\')) return null;

  const segments = routePart.split('/');
  if (segments.length === 0) return null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const dec = decodeSafe(seg);
    if (!seg || seg === '.' || seg === '..' || dec === '.' || dec === '..') return null;
    if (dec.includes('/') || dec.includes('\\')) return null;
    if (i === 0 && (seg.includes(':') || dec.includes(':'))) return null;
  }

  return queryPart ? `${routePart}?${queryPart}` : routePart;
}

function normalizedQueryEntries(query: string): Array<[string, string]> {
  const entries = Array.from(new URLSearchParams(query).entries());
  entries.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return entries;
}

function queriesMatch(itemQuery: string, currentQuery: string): boolean {
  const a = normalizedQueryEntries(itemQuery);
  if (a.length === 0) return true;
  const b = normalizedQueryEntries(currentQuery);
  if (a.length !== b.length) return false;
  return a.every(([k, v], i) => b[i][0] === k && b[i][1] === v);
}

function matchSidebarItem(
  itemPath: string,
  current: string,
  routeId?: string,
  currentQuery = '',
): { matched: true; hasQuery: boolean } | null {
  const clean = normalizeSidebarPath(itemPath);
  if (!clean) return null;
  const qIndex = clean.indexOf('?');
  const routeOnly = qIndex >= 0 ? clean.slice(0, qIndex) : clean;
  const itemQuery = qIndex >= 0 ? clean.slice(qIndex + 1) : '';
  const [page, ...rest] = routeOnly.split('/');
  if (page !== current) return null;
  if (rest.length === 0) {
    if (routeId) return null;
  } else {
    const targetId = decodeSafe(rest.join('/'));
    if (routeId === undefined || routeId !== targetId) return null;
  }
  const hasQuery = itemQuery.length > 0 && normalizedQueryEntries(itemQuery).length > 0;
  if (hasQuery) {
    return queriesMatch(itemQuery, currentQuery) ? { matched: true, hasQuery: true } : null;
  }
  return { matched: true, hasQuery: false };
}

/** Matches an item's normalized path against the active router `current` page, optional `routeId`, and hash query. */
export function isSidebarItemActive(
  itemPath: string,
  current: string,
  routeId?: string,
  currentQuery = '',
): boolean {
  return matchSidebarItem(itemPath, current, routeId, currentQuery) !== null;
}

/** Returns the unique key (`sectionId\0itemId`) of the best active section item, preferring query-specific matches over bare route matches. */
export function findActiveSidebarItemKey(
  sections: readonly ExtensionSidebarSection[],
  current: string,
  routeId?: string,
  currentQuery = '',
): string | null {
  let fallbackKey: string | null = null;
  for (const section of sections) {
    for (const item of section.items) {
      const match = matchSidebarItem(item.path, current, routeId, currentQuery);
      if (!match) continue;
      const key = `${section.id}\0${item.id}`;
      if (match.hasQuery) return key;
      if (fallbackKey === null) fallbackKey = key;
    }
  }
  return fallbackKey;
}

/** Collects, validates, deduplicates and orders extension sidebar sections with per-provider fault isolation. */
export function resolveExtensionSidebarSections(
  providers: readonly ExtensionSidebarSectionProvider[],
  state: AppState,
): ExtensionSidebarSection[] {
  const seenSections = new Set<string>();
  const collected: Array<{ section: ExtensionSidebarSection; order: number; index: number }> = [];
  let index = 0;

  for (const provide of providers) {
    let rawSections: unknown;
    try {
      rawSections = provide(state);
    } catch {
      continue;
    }
    if (!Array.isArray(rawSections)) continue;

    for (const raw of rawSections) {
      if (!raw || typeof raw !== 'object') continue;
      const sec = raw as Partial<ExtensionSidebarSection>;
      const id = typeof sec.id === 'string' ? sec.id.trim() : '';
      const label = typeof sec.label === 'string' ? sec.label.trim() : '';
      if (!id || !label || seenSections.has(id) || !Array.isArray(sec.items)) continue;

      const seenItems = new Set<string>();
      const items: ExtensionSidebarItem[] = [];
      for (const rawItem of sec.items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Partial<ExtensionSidebarItem>;
        const itemId = typeof item.id === 'string' ? item.id.trim() : '';
        const itemLabel = typeof item.label === 'string' ? item.label.trim() : '';
        const path = normalizeSidebarPath(item.path);
        if (!itemId || !itemLabel || !path || seenItems.has(itemId)) continue;
        seenItems.add(itemId);

        let icon: ExtensionSidebarItem['icon'];
        if (isIconComponent(item.icon)) {
          icon = item.icon;
        } else if (typeof item.icon === 'string') {
          icon = normalizeSidebarGlyph(item.icon);
        }

        const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : undefined;
        const floored = typeof item.badge === 'number' && Number.isFinite(item.badge) ? Math.floor(item.badge) : 0;
        const badge = floored > 0 ? floored : undefined;

        items.push({
          id: itemId,
          label: itemLabel,
          path,
          ...(icon !== undefined ? { icon } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(badge !== undefined ? { badge } : {}),
        });
      }

      if (items.length === 0) continue;
      seenSections.add(id);
      const order = typeof sec.order === 'number' && Number.isFinite(sec.order) ? sec.order : 100;
      collected.push({ section: { id, label, order, items }, order, index: index++ });
    }
  }

  collected.sort((a, b) => a.order - b.order || a.index - b.index);
  return collected.map(c => c.section);
}
