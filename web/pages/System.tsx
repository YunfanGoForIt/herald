import { useState } from 'react';
import { Download, HardDriveDownload } from 'lucide-react';
import { api } from '../api';
import { useApp } from '../context';
import { formatTime } from '../format';
import { Badge, Button, Card, Empty, Facts, Field, Tabs, useBusy } from '../components/ui';
import { PageHeader } from './PageHeader';
import { extensionAuth, extensionSettingsTabs, loadedExtensions } from '../extensions';
import { Models } from './Models';
import { Secrets } from './Secrets';
import { Mcp } from './Mcp';

export type SystemSection = 'backup' | 'models' | 'secrets' | 'mcp' | 'skills' | 'events';

/** Backups, service facts, installed skills, executors, secrets, and the full event log. */
export default function System({ section, embedded = false }: { section?: SystemSection; embedded?: boolean }) {
  const { state, run, spaceName } = useApp();
  const [localView, setLocalView] = useState<string>(window.location.hash.startsWith('#/system/secrets') ? 'secrets' : 'backup');
  const owner = state.actor?.role === 'owner' && state.actor.adminView;
  const selected = section || localView;
  const view = !owner && (selected === 'mcp' || selected === 'secrets') ? 'models' : selected;
  const [snapBusy, wrapSnap] = useBusy();
  const [exportBusy, wrapExport] = useBusy();
  const snapshots = state.snapshots || [];
  const skills = state.skills || [];
  const runtime = (state.runtime || {}) as Record<string, any>;
  const extraTabs = extensionSettingsTabs(state);
  const { accountCards } = extensionAuth(state);
  const activeExtTab = !embedded ? extraTabs.find(t => t.id === view) : undefined;

  const titles: Record<SystemSection, { title: string; subtitle: string }> = {
    backup: { title: '备份与服务', subtitle: '本机快照、完整加密备份与当前服务运行环境。' },
    models: { title: '执行器与模型', subtitle: '管理执行器优先级、模型连接与各任务类型的思考强度。' },
    secrets: { title: '凭据', subtitle: '管理智能体和扩展所需的密钥与环境变量。' },
    mcp: { title: 'MCP 服务', subtitle: '按执行器协议、任务受众和空间分配外部工具。更改对新任务生效。' },
    skills: { title: '技能', subtitle: `已安装 ${skills.length} 项可用技能。` },
    events: { title: '运行记录', subtitle: '最近 100 条系统事件与执行记录。' },
  };

  return (
    <>
      {embedded ? (
        <PageHeader title={titles[view as SystemSection]?.title || '系统'} subtitle={titles[view as SystemSection]?.subtitle} />
      ) : (
        <>
          <PageHeader title="系统" subtitle="备份、服务状态、可用技能与完整运行记录。" />
          <Tabs
            value={view}
            onChange={setLocalView}
            options={[
              { value: 'backup', label: '备份与服务' },
              { value: 'models', label: '执行器' },
              ...(owner ? [{ value: 'secrets', label: '凭据' }, { value: 'mcp', label: 'MCP 服务' }] : []),
              { value: 'skills', label: `技能（${skills.length}）` },
              { value: 'events', label: '运行记录' },
              ...extraTabs.map(t => ({ value: t.id, label: t.label })),
            ]}
          />
        </>
      )}

      {activeExtTab && <activeExtTab.component />}

      {view === 'secrets' && <Secrets />}
      {view === 'mcp' && <Mcp />}
      {view === 'backup' && (
        <div className="columns">
          <Card title="备份" subtitle="空闲时每天自动保存：数据库快照保留 30 份，完整资料归档保留最近 2 份。本机快照无法应对整机损毁，请定期下载加密备份。">
            <Facts items={[
              ['本机快照', `${snapshots.length} 份`],
              ['最新快照', snapshots[0] || '—'],
            ]} />
            <div className="button-row">
              <Button variant="secondary" busy={snapBusy} onClick={() => wrapSnap(() => run(() => api.snapshot(), '快照已保存'))}>
                <HardDriveDownload size={15} />立即生成快照
              </Button>
            </div>
            <form
              className="form boxed"
              onSubmit={e => {
                e.preventDefault();
                const form = e.currentTarget;
                const passphrase = String(new FormData(form).get('passphrase'));
                void wrapExport(() => run(async () => {
                  const blob = await api.exportBackup(passphrase);
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `herald-${new Date().toISOString().slice(0, 10)}.enc`;
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                  form.reset();
                }, '加密备份已下载'));
              }}
            >
              <h3>下载完整加密备份</h3>
              <p className="muted small">包含资料、会话和恢复所需密钥，用你设置的口令加密。导出前需暂停正在执行的任务。</p>
              <Field label="导出口令（至少 16 位）">
                <input name="passphrase" type="password" minLength={16} maxLength={256} required autoComplete="new-password" />
              </Field>
              <Button type="submit" busy={exportBusy}><Download size={15} />下载</Button>
            </form>
          </Card>
          <Card title="服务">
            <Facts items={[
              ['启动时间', formatTime(runtime.started)],
              ['Node.js', runtime.node || '—'],
              ['飞书 CLI', runtime.larkVersion ? <Badge tone="muted">{runtime.larkVersion}</Badge> : '—'],
              ['执行容器', runtime.workerReady === undefined ? '—' : runtime.workerReady ? <Badge tone="ok">已就绪</Badge> : <Badge tone="warn">安装中</Badge>],
              ['执行器版本', (state.harnesses || []).some(h => h.version)
                ? <span className="row wrap">{(state.harnesses || []).filter(h => h.version).map(h => <Badge key={h.id} tone="muted">{h.label} {h.version}</Badge>)}</span>
                : '见「执行器与模型」'],
              ['时区', runtime.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone],
              ...Object.entries((runtime.facts && typeof runtime.facts === 'object' ? runtime.facts : {}) as Record<string, any>).map(([k, v]): [string, string] => [k, v === null || v === undefined ? '—' : String(v)]),
            ]} />
          </Card>
          {!embedded && accountCards.map((AccountCard, i) => <AccountCard key={i} />)}
          {loadedExtensions(state).map(([name, web]) => web.system && <web.system key={name} />)}
        </div>
      )}

      {view === 'models' && <Models />}

      {view === 'skills' && (skills.length ? (
        <div className="skill-grid">
          {skills.map(s => (
            <Card key={s.id} className="skill">
              <div className="skill-head"><strong>{s.name}</strong><Badge>{s.source}</Badge></div>
              <p className="muted small clamp-4">{s.description}</p>
            </Card>
          ))}
        </div>
      ) : <Card><Empty title="没有安装技能" /></Card>)}

      {view === 'events' && (
        <Card subtitle="最近 100 条">
          <div className="table-wrap">
            <table>
              <thead><tr><th>时间</th><th>类型</th><th>场景</th><th>内容</th></tr></thead>
              <tbody>
                {state.events.map(e => (
                  <tr key={e.id}>
                    <td className="nowrap">{formatTime(e.created)}</td>
                    <td><Badge tone={e.kind === 'error' ? 'bad' : 'muted'}>{e.kind}</Badge></td>
                    <td className="nowrap">{e.space_id ? spaceName(e.space_id) : '—'}</td>
                    <td>{e.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}
