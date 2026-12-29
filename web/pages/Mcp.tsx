import { useEffect, useState } from 'react';
import { Pencil, Play, Plug, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import { request } from '../api';
import { AUDIENCE_LABEL, describeImport, willResetCredentials, type ImportOutcome } from '../lib/mcp-editor';
import { useApp } from '../context';
import { Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading, Note } from '../components/ui';

type McpTransport = 'stdio' | 'http' | 'sse';
type McpAudience = 'owner' | 'member' | 'guest';

interface McpView {
  name: string;
  label?: string;
  description?: string;
  transport: McpTransport;
  enabled: boolean;
  command?: string;
  args?: string[];
  url?: string;
  audience: McpAudience[];
  spaces: string[];
  envKeys: string[];
  headerKeys: string[];
  source: 'managed' | 'file' | 'extension';
  editable: boolean;
  extension?: string;
  updated?: string;
  proxyDeclared?: boolean;
  shadows?: 'file' | 'extension';
}

interface HarnessMcp {
  id: string;
  label: string;
  where: 'host' | 'container';
  transports: McpTransport[];
}

interface ProbeResult {
  stage?: 'unverified' | 'connect' | 'initialize' | 'tools' | 'initialized' | 'ready';
  ok: boolean;
  transport: string;
  latencyMs?: number;
  status?: number;
  serverInfo?: { name?: string; version?: string };
  toolsCount?: number;
  tools?: { name: string; description: string }[];
  note?: string;
  error?: string;
}

type KvRow = { key: string; value: string; existing?: boolean };

const SOURCE_LABEL: Record<McpView['source'], string> = { managed: '控制台管理', file: 'mcp.json', extension: '扩展内置' };
const TRANSPORT_LABEL: Record<McpTransport, string> = { http: 'HTTP', sse: 'SSE', stdio: 'stdio' };

function KvEditor({
  title,
  hint,
  rows,
  keyPlaceholder,
  onChange,
  onRemoveExisting,
}: {
  title: string;
  hint: string;
  rows: KvRow[];
  keyPlaceholder: string;
  onChange: (next: KvRow[]) => void;
  onRemoveExisting: (key: string) => void;
}) {
  return (
    <div className="form">
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <strong className="small">{title}</strong>
        <Button type="button" small variant="secondary" onClick={() => onChange([...rows, { key: '', value: '' }])}>
          <Plus size={13} />添加
        </Button>
      </div>
      <p className="muted small" style={{ margin: 0 }}>{hint}</p>
      {rows.map((row, idx) => (
        <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr auto', gap: 8, alignItems: 'center' }}>
          <input
            value={row.key}
            readOnly={row.existing}
            placeholder={keyPlaceholder}
            spellCheck={false}
            onChange={e => onChange(rows.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))}
          />
          <input
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={row.value}
            placeholder={row.existing ? '已加密保存，留空不改' : '值（支持 ${secret:name}）'}
            onChange={e => onChange(rows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)))}
          />
          <Button
            type="button"
            small
            variant="ghost"
            aria-label="删除"
            onClick={() => {
              if (row.existing && row.key) onRemoveExisting(row.key);
              onChange(rows.filter((_, i) => i !== idx));
            }}
          >
            <Trash2 size={14} />
          </Button>
        </div>
      ))}
    </div>
  );
}

function ProbeBanner({ result }: { result: ProbeResult }) {
  const unverified = result.stage === 'unverified';
  return (
    <div className="boxed" style={{ marginTop: 10 }}>
      <Note tone={unverified ? 'info' : result.ok ? 'ok' : 'bad'}>
        <strong>{unverified ? '容器命令尚未验证' : result.ok ? '控制服务握手成功' : '连接失败'}</strong>
        {result.latencyMs !== undefined && ` · ${result.latencyMs} ms`}
        {result.status !== undefined && ` · HTTP ${result.status}`}
        {result.serverInfo?.name && ` · ${result.serverInfo.name}${result.serverInfo.version ? ' v' + result.serverInfo.version : ''}`}
        {result.toolsCount !== undefined && ` · 发现 ${result.toolsCount} 个工具`}
        {result.note && ` · ${result.note}`}
        {result.error && `：${result.error}`}
      </Note>
      {result.tools && result.tools.length > 0 && (
        <div className="badge-row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
          {result.tools.slice(0, 24).map(t => (
            <Badge key={t.name} tone="muted">{t.name}</Badge>
          ))}
          {result.tools.length > 24 && <span className="muted small">+{result.tools.length - 24} 个工具</span>}
        </div>
      )}
    </div>
  );
}

function McpFormDialog({
  initial,
  existing,
  spaces,
  onClose,
  onSaved,
}: {
  initial: McpView | null;
  existing: McpView[];
  spaces: { id: string; name: string }[];
  onClose: () => void;
  onSaved: (servers: McpView[]) => void;
}) {
  const isEdit = !!initial;
  const [name, setName] = useState(initial?.name || '');
  const [label, setLabel] = useState(initial?.label || '');
  const [description, setDescription] = useState(initial?.description || '');
  const [transport, setTransport] = useState<McpTransport>(initial?.transport || 'http');
  const [url, setUrl] = useState(initial?.url || '');
  const [command, setCommand] = useState(initial?.command || '');
  const [argsText, setArgsText] = useState((initial?.args || []).join('\n'));
  const [headers, setHeaders] = useState<KvRow[]>(
    (initial?.headerKeys || []).map(k => ({ key: k, value: '', existing: true })),
  );
  const [envRows, setEnvRows] = useState<KvRow[]>(
    (initial?.envKeys || []).map(k => ({ key: k, value: '', existing: true })),
  );
  const [removeHeaderKeys, setRemoveHeaderKeys] = useState<string[]>([]);
  const [removeEnvKeys, setRemoveEnvKeys] = useState<string[]>([]);
  const [audience, setAudience] = useState<McpAudience[]>(initial?.audience || ['owner']);
  const [selectedSpaces, setSelectedSpaces] = useState<string[]>(initial?.spaces || []);
  const [enabled, setEnabled] = useState(initial ? initial.enabled : true);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [probe, setProbe] = useState<ProbeResult | null>(null);

  const collision = !isEdit && existing.find(s => s.name === name.trim().toLowerCase());

  const toggleAud = (a: McpAudience) => {
    setAudience(prev => (prev.includes(a) ? (prev.length > 1 ? prev.filter(x => x !== a) : prev) : [...prev, a]));
  };
  const toggleSpace = (id: string) => {
    setSelectedSpaces(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };
  const pairsFrom = (rows: KvRow[]) =>
    Object.fromEntries(rows.filter(r => r.key.trim() && r.value !== '').map(r => [r.key.trim(), r.value]));

  const buildPayload = () => {
    const isRemote = transport !== 'stdio';
    const args = argsText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return {
      name: name.trim(),
      label: label.trim(),
      description: description.trim(),
      transport,
      enabled,
      ...(isRemote
        ? { url: url.trim(), headers: pairsFrom(headers), removeHeaderKeys }
        : { command: command.trim(), args, env: pairsFrom(envRows), removeEnvKeys }),
      audience,
      spaces: selectedSpaces,
    };
  };

  const changedTarget = willResetCredentials(initial, buildPayload());
  const handleTest = async () => {
    setTesting(true);
    setError('');
    setProbe(null);
    try {
      const payload = buildPayload();
      const res = await request<ProbeResult>('/mcp/test', 'POST', payload);
      setProbe(res);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (collision) return;
    if (changedTarget && !window.confirm('更换服务目标将清除原凭据，只有本次新填的值会保留。确认保存？')) return;
    setBusy(true);
    setError('');
    try {
      const payload = { ...buildPayload(), confirmReset: changedTarget };
      const data = isEdit
        ? await request<{ servers: McpView[] }>(`/mcp/${encodeURIComponent(initial!.name)}`, 'PUT', payload)
        : await request<{ servers: McpView[] }>('/mcp', 'POST', payload);
      onSaved(data.servers);
      onClose();
    } catch (err: any) {
      setError(String(err?.message || err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={isEdit ? `编辑 MCP：${initial!.name}` : '新增 MCP 服务'} onClose={onClose}>
      <form className="form" onSubmit={handleSubmit} onChange={() => setProbe(null)}>
        {collision && <Note tone="warn">
          {collision.editable ? '标识已存在。请关闭此窗口并编辑原服务，或换一个标识。' : '该标识已由文件或扩展使用，请更换标识。'}
        </Note>}
        <div className="form-grid">
          <Field label="服务标识" hint="小写字母、数字、_、-（1–32 位），不能为 herald">
            <input value={name} readOnly={isEdit} required spellCheck={false} placeholder="context7" onChange={e => setName(e.target.value)} />
          </Field>
          <Field label="显示名称（可选）">
            <input value={label} placeholder="Context7 文档" onChange={e => setLabel(e.target.value)} />
          </Field>
          <Field label="传输协议">
            <select value={transport} onChange={e => setTransport(e.target.value as McpTransport)}>
              <option value="http">HTTP（Streamable HTTP）</option>
              <option value="sse">SSE（Server-Sent Events）</option>
              <option value="stdio">stdio（容器内启动）</option>
            </select>
          </Field>
          <Field label="状态">
            <select value={enabled ? 'on' : 'off'} onChange={e => setEnabled(e.target.value === 'on')}>
              <option value="on">已启用</option>
              <option value="off">已停用</option>
            </select>
          </Field>
        </div>

        <Field label="说明（可选）">
          <input value={description} placeholder="提供库文档检索工具" onChange={e => setDescription(e.target.value)} />
        </Field>

        {transport !== 'stdio' ? (
          <>
            <Field label="服务 URL" hint="支持 http:// 或 https://，自动阻止云元数据地址">
              <input value={url} required spellCheck={false} placeholder="https://mcp.example.com/mcp" onChange={e => setUrl(e.target.value)} />
            </Field>
            <KvEditor
              title="请求头（Headers）"
              hint="值加密保存，不会回显；支持 ${secret:name} 或 ${secret:name.field} 引用凭据库。"
              rows={headers}
              keyPlaceholder="Authorization"
              onChange={setHeaders}
              onRemoveExisting={k => setRemoveHeaderKeys(prev => [...prev, k])}
            />
          </>
        ) : (
          <>
            <Field label="启动命令（command）" hint="在隔离任务容器内通过 stdio 启动">
              <input value={command} required spellCheck={false} placeholder="npx" onChange={e => setCommand(e.target.value)} />
            </Field>
            <Field label="参数（每行一个）">
              <textarea rows={3} spellCheck={false} value={argsText} placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/workspace'} onChange={e => setArgsText(e.target.value)} />
            </Field>
            <KvEditor
              title="环境变量（Env）"
              hint="值加密保存，不会回显；支持 ${secret:name} 或 ${secret:name.field} 引用凭据库。"
              rows={envRows}
              keyPlaceholder="API_KEY"
              onChange={setEnvRows}
              onRemoveExisting={k => setRemoveEnvKeys(prev => [...prev, k])}
            />
          </>
        )}

        {changedTarget && (
          <Note tone="warn">服务地址、启动命令或参数已变更。请重新填写认证值，保存后原有值将清除。</Note>
        )}
        <Field label="可用受众" hint="引用私人凭据时仅限本人。成员或 CLI 好友请使用专用权限。普通访客无法使用外部 MCP。">
          <div className="row wrap" style={{ gap: 14 }}>
            {(['owner', 'member', 'guest'] as McpAudience[]).map(a => (
              <label key={a} className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={audience.includes(a)} onChange={() => toggleAud(a)} />
                <span>{AUDIENCE_LABEL[a]}</span>
              </label>
            ))}
          </div>
        </Field>

        <Field label="限定空间（可选）" hint="不勾选表示全部空间可用">
          <div className="row wrap" style={{ gap: 14 }}>
            {spaces.map(s => (
              <label key={s.id} className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={selectedSpaces.includes(s.id)} onChange={() => toggleSpace(s.id)} />
                <span>{s.name}</span>
              </label>
            ))}
          </div>
        </Field>

        {error && <ErrorNote>{error}</ErrorNote>}
        {probe && <ProbeBanner result={probe} />}

        <div className="button-row">
          <Button type="submit" disabled={!!collision || testing} busy={busy}>保存</Button>
          <Button type="button" variant="secondary" disabled={!!collision || busy} busy={testing} onClick={() => void handleTest()}>
            <Play size={14} />{transport === 'stdio' ? '检查配置' : '测试握手'}
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
        </div>
      </form>
    </Dialog>
  );
}

function McpImportDialog({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: (servers: McpView[], results: ReturnType<typeof describeImport>) => void;
}) {
  const [text, setText] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const [audience, setAudience] = useState<McpAudience[]>(['owner']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggleAud = (a: McpAudience) => {
    setAudience(prev => (prev.includes(a) ? (prev.length > 1 ? prev.filter(x => x !== a) : prev) : [...prev, a]));
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const data = await request<ImportOutcome & { servers: McpView[] }>('/mcp/import', 'POST', {
        json: text, audience, overwrite,
      });
      const results = describeImport(data);
      if (!results.length) {
        setError('没有可导入的服务，请检查 JSON 内容。');
        return;
      }
      if (results.every(item => item.skipped)) {
        setError(results.map(item => item.name + ' · ' + item.status).join('；'));
        return;
      }
      onImported(data.servers, results);
      onClose();
    } catch (err: any) {
      setError(String(err?.message || err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="粘贴 JSON 导入 MCP 服务" onClose={onClose}>
      <form className="form" onSubmit={handleImport}>
        <Field label="mcpServers JSON" hint="兼容 Claude Desktop / Cursor / Antigravity / VS Code 格式（含 url / serverUrl / command）">
          <textarea
            rows={10}
            required
            spellCheck={false}
            value={text}
            placeholder={'{\n  "mcpServers": {\n    "context7": {\n      "url": "https://mcp.context7.com/mcp",\n      "headers": { "Authorization": "Bearer ${secret:context7}" }\n    }\n  }\n}'}
            onChange={e => { setText(e.target.value); setOverwrite(false); setError(''); }}
          />
        </Field>
        <Field label="新增服务的受众" hint="普通访客无法使用外部 MCP。已有服务保留原来的受众和空间。">
          <div className="row wrap" style={{ gap: 14 }}>
            {(['owner', 'member', 'guest'] as McpAudience[]).map(a => (
              <label key={a} className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={audience.includes(a)} onChange={() => toggleAud(a)} />
                <span>{AUDIENCE_LABEL[a]}</span>
              </label>
            ))}
          </div>
        </Field>
        <label className="row">
          <input type="checkbox" checked={overwrite} onChange={e => { setOverwrite(e.target.checked); setError(''); }} />
          允许更新同名的控制台服务
        </label>
        <p className="small muted">默认跳过同名服务。更新时保留未填写的凭据。如要更换已有凭据的服务目标，请单独编辑确认。</p>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div className="button-row">
          <Button type="submit" busy={busy}><Upload size={14} />{overwrite ? '导入并更新同名服务' : '仅导入新服务'}</Button>
          <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function Mcp() {
  const { spaces, spaceName, refresh } = useApp();
  const [servers, setServers] = useState<McpView[] | null>(null);
  const [harnesses, setHarnesses] = useState<HarnessMcp[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [importResults, setImportResults] = useState<ReturnType<typeof describeImport>>([]);
  const [editing, setEditing] = useState<McpView | null | undefined>(undefined);
  const [importing, setImporting] = useState(false);
  const [testingName, setTestingName] = useState<string | null>(null);
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({});

  const load = async () => {
    setError('');
    try {
      const data = await request<{ servers: McpView[]; harnesses: HarnessMcp[] }>('/mcp');
      setServers(data.servers);
      setHarnesses(data.harnesses);
      setProbes({});
    } catch (e: any) {
      setError(String(e?.message || e));
    }
  };

  useEffect(() => { void load(); }, []);

  const syncSaved = (next: McpView[], msg?: string) => {
    setServers(next);
    setProbes({});
    setNotice(msg || '');
    setImportResults([]);
    void refresh();
  };

  const handleTest = async (name: string) => {
    setTestingName(name);
    setError('');
    try {
      const res = await request<ProbeResult>(`/mcp/${encodeURIComponent(name)}/test`, 'POST', {});
      setProbes(prev => ({ ...prev, [name]: res }));
    } catch (e: any) {
      setProbes(prev => ({ ...prev, [name]: { ok: false, transport: 'http', error: String(e?.message || e) } }));
    } finally {
      setTestingName(null);
    }
  };

  const handleToggle = async (s: McpView) => {
    setError('');
    try {
      const data = await request<{ servers: McpView[] }>(`/mcp/${encodeURIComponent(s.name)}/toggle`, 'PATCH', { enabled: !s.enabled });
      syncSaved(data.servers, `${s.name} 已${!s.enabled ? '启用' : '停用'}`);
    } catch (e: any) {
      setError(String(e?.message || e));
    }
  };

  const handleDelete = async (s: McpView) => {
    if (!window.confirm(`删除 MCP 服务「${s.label || s.name}」？对应的加密环境变量/请求头会一并清除。`)) return;
    setError('');
    try {
      const data = await request<{ servers: McpView[] }>(`/mcp/${encodeURIComponent(s.name)}`, 'DELETE');
      syncSaved(data.servers, `已删除 ${s.name}`);
    } catch (e: any) {
      setError(String(e?.message || e));
    }
  };

  if (error && !servers) return <Card title="MCP 服务"><ErrorNote>{error}</ErrorNote></Card>;
  if (!servers) return <Card title="MCP 服务"><Loading /></Card>;

  return (
    <>
      <div className="row wrap" style={{ gap: 8, marginBottom: 12, justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <Button onClick={() => setEditing(null)}><Plus size={14} />新增 MCP 服务</Button>
          <Button variant="secondary" onClick={() => setImporting(true)}><Upload size={14} />粘贴 JSON 导入</Button>
        </div>
        <Button variant="ghost" small onClick={() => void load()}><RefreshCw size={14} />刷新</Button>
      </div>

      {importResults.length > 0 && (
        <div className="boxed" style={{ marginBottom: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>导入结果</strong>
            <Button small variant="ghost" onClick={() => setImportResults([])}>收起</Button>
          </div>
          {importResults.map((item, i) => (
            <div key={i} className="row wrap">
              <Badge tone={item.skipped ? 'warn' : 'ok'}>{item.name}</Badge>
              <span>{item.status}</span>
            </div>
          ))}
        </div>
      )}
      {notice && <div style={{ marginBottom: 12 }}><Note tone="ok">{notice}</Note></div>}
      {error && <div style={{ marginBottom: 12 }}><ErrorNote>{error}</ErrorNote></div>}

      {harnesses.length > 0 && (
        <details style={{ marginBottom: 12 }}>
          <summary>查看执行器协议与网络要求</summary>
          {harnesses.map(h => (
            <div key={h.id} className="row wrap small" style={{ marginTop: 8 }}>
              <strong>{h.label}</strong>
              {h.transports.map(t => <Badge key={t}>{TRANSPORT_LABEL[t]}</Badge>)}
              <span className="muted">{h.where === 'host' ? '宿主连接远程服务' : '经容器出口'}</span>
              {h.id === 'pi' && <span>命令行桥接</span>}
              {(h.id === 'acp' || h.id === 'opencode') && <span>ACP 远程协议需对端声明支持</span>}
              {!h.transports.length && <span>尚未声明支持的协议</span>}
            </div>
          ))}
          <p className="small muted">握手测试在控制服务执行。容器访问远程 MCP 需要出口允许对应的 POST 请求。SSE 还需允许服务返回的消息端点。</p>
        </details>
      )}

      {!servers.length ? (
        <Card title="MCP 服务">
          <Empty title="还没有外部 MCP 服务">
            点击「新增 MCP 服务」或导入 Claude / Cursor 格式的 mcpServers JSON。保存后按协议分配给支持的执行器。
          </Empty>
        </Card>
      ) : (
        <div className="form">
          {servers.map(s => (
            <Card
              key={s.name}
              title={s.label ? `${s.label} (${s.name})` : s.name}
              subtitle={s.description || (s.url ? s.url : `${s.command || ''} ${(s.args || []).join(' ')}`.trim())}
              actions={(
                <div className="row wrap" style={{ gap: 6 }}>
                  <Badge tone="info">{TRANSPORT_LABEL[s.transport]}</Badge>
                  <Badge tone="muted">{SOURCE_LABEL[s.source]}{s.extension ? ` · ${s.extension}` : ''}</Badge>
                  <Badge tone={s.enabled ? 'ok' : 'muted'} dot>{s.enabled ? '已启用' : '已停用'}</Badge>
                </div>
              )}
            >
              <div className="badge-row" style={{ flexWrap: 'wrap', marginBottom: 10 }}>
                <Plug size={13} className="muted" />
                <span className="muted small">受众：{s.audience.map(a => AUDIENCE_LABEL[a]).join(' / ')}</span>
                <span className="muted small">· 空间：{s.spaces.length ? s.spaces.map(spaceName).join('、') : '全部'}</span>
                {s.headerKeys.length > 0 && <Badge tone="muted">Headers: {s.headerKeys.join(', ')}</Badge>}
                {s.envKeys.length > 0 && <Badge tone="muted">Env: {s.envKeys.join(', ')}</Badge>}
              </div>

              {s.shadows && (
                <Note tone="warn">此配置优先于 {SOURCE_LABEL[s.shadows]} 中的同名服务。停用时两者都不挂载，删除此配置后会恢复下层服务。</Note>
              )}
              {s.enabled && harnesses.length > 0 && (
                <p className="small muted">
                  支持该协议的执行器 · {harnesses.filter(h => h.transports.includes(s.transport)).map(h => h.id === 'pi' ? h.label + '（命令行桥接）' : h.label).join('、') || '暂无'}
                </p>
              )}
              {s.enabled && s.url && !s.proxyDeclared && (
                <Note tone="warn">只读容器代理配置中未找到这个端点。请核对出口规则，保存服务不会自动开放网络权限。</Note>
              )}
              <div className="button-row">
                <Button small variant="secondary" busy={testingName === s.name} onClick={() => void handleTest(s.name)}>
                  <Play size={13} />{s.transport === 'stdio' ? '检查配置' : '测试握手'}
                </Button>
                {s.editable && (
                  <>
                    <Button small variant="secondary" onClick={() => void handleToggle(s)}>
                      {s.enabled ? '停用' : '启用'}
                    </Button>
                    <Button small variant="secondary" onClick={() => setEditing(s)}>
                      <Pencil size={13} />编辑
                    </Button>
                    <Button small variant="ghost" onClick={() => void handleDelete(s)}>
                      <Trash2 size={13} />删除
                    </Button>
                  </>
                )}
              </div>

              {probes[s.name] && <ProbeBanner result={probes[s.name]} />}
            </Card>
          ))}
        </div>
      )}

      {editing !== undefined && (
        <McpFormDialog
          initial={editing}
          existing={servers}
          spaces={spaces.filter(s => s.kind !== 'shared')}
          onClose={() => setEditing(undefined)}
          onSaved={next => syncSaved(next, editing ? '已更新 MCP 服务' : '已添加 MCP 服务')}
        />
      )}
      {importing && (
        <McpImportDialog
          onClose={() => setImporting(false)}
          onImported={(next, results) => { syncSaved(next); setImportResults(results); }}
        />
      )}
    </>
  );
}
