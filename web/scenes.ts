// Scene (space) model on the client. The server is the source of truth for order, platform and
// connectors; the fallbacks here only keep the page usable against an older server.

import type { AppState, ConnectionInfo, Connections, ConnectorId, CredentialRow, Space } from './types';
import type { Tone } from './format';

import { createTranslator, getLocale } from './i18n';
import messages from './locales/overview';

const tr = createTranslator(messages);

export const CONNECTOR_LABEL: Record<string, string> = {
  get feishu() { return tr('feishuBot'); },
  get qq() { return tr('qqBot'); },
  get weixin() { return tr('weixin'); },
  gitlab: 'GitLab',
};
/** Card title: the core label, else the label an extension's connector sent with its status. */
export const connectorLabel = (connector: ConnectorId, info?: ConnectionInfo) => CONNECTOR_LABEL[connector] || info?.label || connector;

const KIND_ORDER: Record<string, number> = { private: 0, shared: 1, company: 2 };

function deriveConnectors(space: Pick<Space, 'id' | 'kind' | 'platform'>, creds: CredentialRow[]): ConnectorId[] {
  if (space.kind === 'private' || space.kind === 'shared') return [];
  if (space.platform === 'qq') return ['qq'];
  // Fallback only: the server sends each scene's connectors (store.ts connectorsFor, which also knows profile.gitlab.scene).
  const hasGitlab = creds.some(c => c.space_id === space.id && c.kind === 'gitlab');
  return hasGitlab ? ['feishu', 'gitlab', 'weixin'] : ['feishu', 'weixin'];
}

export function normalizeSpaces(state: AppState): Space[] {
  const creds = state.credentials || [];
  const spaces = (state.spaces || []).map((raw: any, index: number): Space => {
    const kind = raw.kind as Space['kind'];
    let platform: Space['platform'] = raw.platform ?? null;
    if (!platform && kind === 'company') {
      platform = creds.some(c => c.space_id === raw.id && c.kind === 'qq') ? 'qq' : 'feishu';
    }
    const position = typeof raw.position === 'number'
      ? raw.position
      // Old server: private, shared, Feishu companies in creation order, then QQ.
      : 100 * (KIND_ORDER[kind] ?? 3) + (platform === 'qq' ? 50 : 0) + index;
    const connectors = Array.isArray(raw.connectors) ? raw.connectors : deriveConnectors({ id: raw.id, kind, platform }, creds);
    const name = raw.id === 'guest' && raw.name === messages.cliVisitors[1] ? tr('cliVisitors')
      : raw.id === 'private' && raw.name === messages.personalMemory[1] ? tr('personalMemory')
      : raw.id === 'shared' && raw.name === messages.sharedKnowledge[1] ? tr('sharedKnowledge') : raw.name;
    return { id: raw.id, name, kind, platform, position, connectors, created: raw.created, webAdmission: raw.webAdmission, locale: raw.locale };
  });
  return spaces.sort((a, b) => a.position - b.position);
}

function isNewConnections(value: unknown): value is Connections {
  if (!value || typeof value !== 'object') return false;
  const keys = Object.keys(value);
  // The old shape is keyed "space:kind" with {message, updated}; the new one is keyed by space id.
  return keys.length === 0 || !keys.some(k => k.includes(':'));
}

// Only the built-in status phrases are localized. Preserve diagnostic text from upstream services.
const details = ['notConfigured', 'disabled', 'enabled', 'loginRequired', 'signedIn', 'ownerOpenId', 'qqBinding',
  'notLoaded', 'unreadable', 'startFailed'] as const;
function localizeDetails(connections: Connections): Connections {
  if (getLocale() === 'zh-CN') return connections;
  const out: Connections = {};
  for (const [space, items] of Object.entries(connections)) {
    out[space] = { ...items };
    for (const [id, info] of Object.entries(items)) {
      if (!info?.detail) continue;
      const key = details.find(k => messages[k][1] === info.detail);
      if (key) out[space][id] = { ...info, detail: tr(key) };
      else if (id === 'gitlab') out[space][id] = { ...info, detail: info.detail.replace(messages.viaProxy[1], tr('viaProxy')) };
    }
  }
  return out;
}

/** Per-scene connector summary, from `state.connections` or derived from credential rows. */
export function connectionSummary(state: AppState, spaces: Space[]): Connections {
  if (isNewConnections(state.connections) && Object.keys(state.connections || {}).length > 0) {
    return localizeDetails(state.connections);
  }
  const creds = state.credentials || [];
  const legacy = (state.connections || {}) as Record<string, { message?: string; updated?: string }>;
  const row = (space: string, kind: string) => creds.find(c => c.space_id === space && c.kind === kind);
  const out: Connections = {};
  for (const space of spaces) {
    const entry: Partial<Record<ConnectorId, ConnectionInfo>> = {};
    for (const connector of space.connectors) {
      let info: ConnectionInfo;
      const r = row(space.id, connector);
      const live = legacy[`${space.id}:${connector}`];
      info = { configured: !!r, enabled: !!r, updated: r?.updated, detail: live?.message };

      entry[connector] = info;
    }
    out[space.id] = entry;
  }
  return localizeDetails(out);
}

const BAD = /error|fail|needs|reconnect|expired|invalid|失败|错误|断开|过期|重新/i;
const GOOD = /^(ok|ready|connected|healthy|online)$|已就绪|已启动|已连接|正常/i;

export interface Health {
  tone: Tone;
  label: string;
}

/** Badge for one connector. Optional connectors that are simply not set up are neutral. */
export function connectorHealth(connector: ConnectorId, info: ConnectionInfo | undefined): Health {
  const required = !!info?.required || connector === 'feishu' || connector === 'qq';
  if (!info || !info.configured) return required ? { tone: 'warn', label: tr('setupRequired') } : { tone: 'muted', label: tr('notConfigured') };
  if (!info.enabled) return { tone: 'muted', label: tr('disabled') };
  // Current server: status is 'ok' | 'needs_action' | 'off'.
  if (info.status === 'ok') return { tone: 'ok', label: tr('healthy') };
  if (info.status === 'needs_action') return { tone: 'bad', label: tr('blocked') };
  if (info.status === 'off') return { tone: 'muted', label: tr('off') };
  const text = `${info.status || ''} ${info.detail || ''}`;
  if (BAD.test(text)) return { tone: 'bad', label: tr('blocked') };
  if (GOOD.test(info.status || '') || GOOD.test(info.detail || '') || !info.status) return { tone: 'ok', label: tr('healthy') };
  return { tone: 'info', label: info.status || tr('configured') };
}

/** Worst health across a scene's connectors, for the nav dot. */
export function sceneHealth(space: Space, connections: Connections): Tone {
  const order: Tone[] = ['bad', 'warn', 'info', 'ok', 'muted'];
  let worst: Tone = 'muted';
  for (const c of space.connectors) {
    const tone = connectorHealth(c, connections[space.id]?.[c]).tone;
    if (order.indexOf(tone) < order.indexOf(worst)) worst = tone;
  }
  return worst;
}
