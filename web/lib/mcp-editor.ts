// Editing a service can change the destination of a saved credential.
interface Target {
  url?: string;
  command?: string;
  args?: string[];
}
export const AUDIENCE_LABEL = { owner: '本人', member: '成员', guest: 'CLI 成员' };

export function willResetCredentials(
  initial: (Target & { headerKeys: string[]; envKeys: string[] }) | null,
  next: Target,
) {
  if (!initial || initial.headerKeys.length + initial.envKeys.length === 0) return false;
  return initial.url !== next.url || initial.command !== next.command ||
    JSON.stringify(initial.args || []) !== JSON.stringify(next.args || []);
}

export interface ImportOutcome {
  imported: string[];
  updated: string[];
  skipped: { name: string; reason: string }[];
  servers: { name: string; enabled: boolean }[];
}

export function describeImport(outcome: ImportOutcome) {
  const disabled = new Set(outcome.servers.filter(s => !s.enabled).map(s => s.name));
  const describe = (name: string, action: string) => ({
    name, status: disabled.has(name) ? action + ' · 已停用' : action, skipped: false,
  });
  return [
    ...outcome.imported.map(name => describe(name, '已新增')),
    ...outcome.updated.map(name => describe(name, '已更新')),
    ...outcome.skipped.map(({ name, reason }) => ({ name, status: '已跳过 · ' + reason, skipped: true })),
  ];
}
