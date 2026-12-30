import { useEffect, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { request } from '../api';
import { Badge, Button, Card, Checkbox, Dialog, ErrorNote, Field, Loading, Note, useBusy } from '../components/ui';
import { formatTime } from '../format';

type Provider = { id: string; protocol: string; endpoint: string; enabled?: boolean };
const prices = { inputPrice: '输入', outputPrice: '输出', cachePrice: '缓存读取', cacheWritePrice: '缓存写入' };
type Profile = {
  id: string; provider: string; harness: string; model: string; enabled?: boolean;
  roles?: string[]; spaces?: string[]; effort?: string; currency?: string; cacheTtlMs?: number;
} & Partial<Record<keyof typeof prices, number>>;
type Config = { providers: Provider[]; profiles: Profile[] };
type View = {
  revision: string; config: Config; readOnly: boolean; saved: string[];
  disabled: Record<keyof Config, string[]>;
  spaces: { id: string; name: string }[];
  harnesses: { id: string; label: string; protocols: string[] }[];
  status: Record<string, { ready: boolean; reason?: string; limitedUntil?: string }>;
};
type Options = { roles: { id: string; label: string }[]; efforts: string[] };
type Editor = { kind: 'providers'; row?: Provider } | { kind: 'profiles'; row?: Profile };

function ProviderFields({ row, view }: { row?: Provider; view: View }) {
  const saved = !!row && view.saved.includes(row.id);
  const [endpoint, setEndpoint] = useState(row?.endpoint || '');
  const [protocol, setProtocol] = useState(row?.protocol || 'openai');
  const changed = !!row && (row.endpoint !== endpoint.trim() || row.protocol !== protocol);
  return <>
    <Field label="协议" hint={view.harnesses.some(h => h.protocols.includes(protocol)) ? undefined : '当前未启用支持此协议的执行器。'}>
      <select name="protocol" value={protocol} disabled={view.readOnly} onChange={e => setProtocol(e.target.value)}>
        <option value="openai">OpenAI</option>
        <option value="anthropic">Anthropic</option>
        <option value="gemini">Gemini</option>
      </select>
    </Field>
    <Field label="接口地址" wide hint="请填写服务商提供的基础地址，保留版本路径，省略凭据和查询参数。">
      <input type="url" required name="endpoint" placeholder="https://api.example.com/v1" readOnly={view.readOnly}
        value={endpoint} onChange={e => setEndpoint(e.target.value)} />
    </Field>
    <Field label="API Key" hint={changed ? '地址或协议已变更，请重新填写密钥。' : saved ? '已保存，留空保留原有密钥组。' : undefined}>
      <input type="password" autoComplete="new-password" name="apiKey" required={!saved || changed} />
    </Field>
    <Field label="备用密钥" hint="多个用英文逗号分隔。更换主密钥时将同时替换全部备用密钥。">
      <input type="password" autoComplete="new-password" name="fallbackKeys" />
    </Field>
  </>;
}

function ProfileFields({ row, view, roles, efforts }: Options & { row?: Profile; view: View }) {
  const [provider, setProvider] = useState(row?.provider || view.config.providers[0]?.id);
  const protocol = view.config.providers.find(p => p.id === provider)?.protocol;
  const compatible = view.harnesses.filter(h => protocol && h.protocols.includes(protocol));
  const missingRoles = row?.roles?.filter(id => !roles.some(r => r.id === id)) || [];
  const missingSpaces = row?.spaces?.filter(id => !view.spaces.some(s => s.id === id)) || [];
  return <>
    <Field label="模型名" hint={protocol === 'gemini' ? '填写模型 ID，省略 models/ 前缀。' : undefined}><input required name="model" defaultValue={row?.model} spellCheck={false} /></Field>
    <Field label="服务商">
      <select name="provider" value={provider} onChange={e => setProvider(e.target.value)}>
        {view.config.providers.map(p => <option key={p.id} value={p.id}>{p.id} · {p.protocol}</option>)}
      </select>
    </Field>
    <Field label="执行器">
      <select key={provider} required name="harness" defaultValue={row?.harness}>
        {!compatible.length && <option value="">没有支持此协议的执行器</option>}
        {compatible.map(h => <option key={h.id} value={h.id}>{h.label}</option>)}
      </select>
    </Field>
    <Field label="思考强度">
      <select name="effort" defaultValue={row?.effort || ''}>
        <option value="">沿用任务设置</option>
        {efforts.map(e => <option key={e} value={e}>{e}</option>)}
      </select>
    </Field>
    <Field label="缓存有效期（分钟）" hint="留空沿用系统设置，0 关闭缓存复用，最长 24 小时。">
      <input type="number" min="0" max="1440" step="any" name="ttl"
        defaultValue={row?.cacheTtlMs == null ? '' : row.cacheTtlMs / 60000} />
    </Field>
    <div className="field field-wide">
      <span className="field-label">任务类型 · 留空匹配全部</span>
      <div className="row wrap">{[...roles, ...missingRoles.map(id => ({ id, label: id + '（已失效）' }))].map(r =>
        <label className="checkbox" key={r.id}><input type="checkbox" name="roles" value={r.id} defaultChecked={row?.roles?.includes(r.id)} />{r.label}</label>)}</div>
    </div>
    <div className="field field-wide">
      <span className="field-label">空间 · 留空匹配全部，包括新增空间</span>
      <div className="row wrap">{[...view.spaces, ...missingSpaces.map(id => ({ id, name: id + '（已失效）' }))].map(s =>
        <label className="checkbox" key={s.id}><input type="checkbox" name="spaces" value={s.id}
          defaultChecked={row?.spaces?.includes(s.id)} />{s.name}</label>)}</div>
    </div>
    <Field wide label="每百万 token 单价 · 币种" hint="留空按 USD 计价。缓存写入默认沿用输入单价，其余单价默认为 0。">
      <input name="currency" pattern="[A-Za-z]{3}" placeholder="USD" defaultValue={row?.currency} />
    </Field>
    {(Object.keys(prices) as (keyof typeof prices)[]).map(key =>
      <Field key={key} label={prices[key]}>
        <input type="number" name={key} min="0" step="any" defaultValue={row?.[key]} />
      </Field>)}
  </>;
}

export function ExecutionProfiles({ roles, efforts }: Options) {
  const [view, setView] = useState<View>();
  const [editor, setEditor] = useState<Editor>();
  const [error, setError] = useState('');
  const [busy, run] = useBusy();
  const update = (body?: object, method = 'PUT') => run(async () => {
    setError('');
    try {
      setView(await request<View>('/execution', body ? method : 'GET', body && { ...body, revision: view?.revision }));
      setEditor(undefined);
    } catch (e) { setError((e as Error).message); }
  });
  useEffect(() => { void update(); }, []);
  if (!view) return <Card title="执行档案">{error ? <>
    <ErrorNote>{error}</ErrorNote><Button small onClick={() => void update()}>重试</Button>
  </> : <Loading />}</Card>;

  const { config, readOnly, saved, disabled } = view;
  const { providers, profiles } = config;
  const open = (next?: Editor) => { setError(''); setEditor(next); };
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editor || busy) return;
    const form = new FormData(e.currentTarget);
    const value = (key: string) => String(form.get(key) || '').trim();
    const id = value('id');
    const enabled = editor.row?.enabled === false ? form.has('enabled') : editor.row?.enabled;
    if (editor.kind === 'providers') {
      const apiKey = value('apiKey');
      const fallbackKeys = value('fallbackKeys').split(',').map(s => s.trim()).filter(Boolean);
      if (!apiKey && fallbackKeys.length) return setError('更新备用密钥时，请同时填写主密钥');
      const next = { id, enabled, endpoint: value('endpoint'), protocol: value('protocol') };
      void update({
        config: readOnly ? undefined : { profiles, providers: editor.row ? providers.map(p => p.id === id ? next : p) : [...providers, next] },
        credentials: apiKey ? [{ id, apiKey, fallbackKeys }] : [],
      });
    } else {
      const selected = (key: string) => form.has(key) ? form.getAll(key).map(String) : undefined;
      const next: Profile = {
        id, enabled, model: value('model'), harness: value('harness'), provider: value('provider'), effort: value('effort') || undefined,
        spaces: selected('spaces'), roles: selected('roles'), currency: value('currency') || undefined,
        cacheTtlMs: value('ttl') ? Math.round(Number(value('ttl')) * 60000) : undefined,
      };
      for (const key of Object.keys(prices) as (keyof typeof prices)[]) if (value(key)) next[key] = Number(value(key));
      void update({ config: { providers, profiles: editor.row ? profiles.map(p => p.id === id ? next : p) : [...profiles, next] } });
    }
  }

  function move(index: number, direction: number) {
    const next = [...profiles];
    const other = index + direction;
    [next[index], next[other]] = [next[other], next[index]];
    void update({ config: { providers, profiles: next } });
  }
  function controls(item: Editor & { row: Provider | Profile }) {
    const { kind, row } = item;
    const { id } = row;
    const paused = disabled[kind].includes(id);
    const used = kind === 'providers' && profiles.some(p => p.provider === id);
    return <div className="button-row">
      {row.enabled === false ? <Badge>配置已停用</Badge> :
        <Button small variant="secondary" disabled={busy} onClick={() => void update({ kind, id, enabled: paused }, 'PATCH')}>
          {paused ? '恢复' : '暂停'}
        </Button>}
      {(!readOnly || kind === 'providers') && <Button small variant="secondary" disabled={busy} onClick={() => open(item)}>
        {readOnly ? '更换密钥' : '编辑'}
      </Button>}
      {kind === 'providers' && saved.includes(id) && <Button small variant="ghost" disabled={busy} onClick={() => {
        if (window.confirm(`撤销 ${id} 的全部密钥？关联档案将暂停接收任务。`)) void update({ credentials: [{ id, revoke: true }] });
      }}>撤销密钥</Button>}
      {!readOnly && <Button small variant="ghost" disabled={busy || used} title={used ? '请先移除关联档案' : undefined}
        onClick={() => {
          if (window.confirm(kind === 'providers' ? `删除服务商 ${id} 和已保存的密钥？` : `删除档案 ${id}？没有其他档案匹配的任务将使用默认连接。`)) {
            void update({ config: { ...config, [kind]: config[kind].filter(p => p.id !== id) } });
          }
        }}>删除</Button>}
    </div>;
  }

  return <Card title="执行档案" subtitle="同一执行器可以连接多个服务商。任务匹配到档案后，只在匹配范围内调度。同一执行器优先使用排在前面的可用档案。"
    actions={<Button small variant="ghost" disabled={busy} onClick={() => void update()}>刷新</Button>}>
    {readOnly && <Note>部署文件管理服务商和档案。可在这里更换密钥或临时暂停调度。</Note>}
    {!editor && error && <ErrorNote>{error}</ErrorNote>}
    <div className="harness-cards">
      <div className="harness-card-head">
        <strong>服务商 · {providers.length}</strong>
        {!readOnly && <Button small variant="secondary" disabled={busy} onClick={() => open({ kind: 'providers' })}>添加服务商</Button>}
      </div>
      {providers.map(p => <div className="harness-card" key={p.id}>
        <div className="harness-card-head">
          <div className="harness-title-group">
            <strong>{p.id}</strong><Badge>{p.protocol}</Badge>
            <Badge tone={saved.includes(p.id) ? 'ok' : 'warn'}>{saved.includes(p.id) ? '已保存密钥' : '待配置密钥'}</Badge>
            {disabled.providers.includes(p.id) && <Badge>已暂停</Badge>}
          </div>
          {controls({ kind: 'providers', row: p })}
        </div>
        <span className="muted small" style={{ overflowWrap: 'anywhere' }}>{p.endpoint}</span>
      </div>)}
      {providers.length > 0 && <div className="harness-card-head">
        <strong>档案 · {profiles.length}</strong>
        {!readOnly && <Button small disabled={busy || !view.harnesses.length} onClick={() => open({ kind: 'profiles' })}>添加档案</Button>}
      </div>}
      {profiles.map((p, i) => {
        const status = view.status[p.id];
        const spaces = p.spaces?.map(id => view.spaces.find(s => s.id === id)?.name || id).join('、');
        const harness = view.harnesses.find(h => h.id === p.harness)?.label || p.harness;
        return <div className="harness-card" key={p.id}>
          <div className="harness-card-head">
            <div className="harness-title-group">
              <span className="harness-rank">{i + 1}</span><strong>{p.id}</strong>
              <Badge dot tone={status.ready ? 'ok' : 'warn'}>{status.ready ? '可用' : status.reason}</Badge>
              {status.limitedUntil && <span className="small">{formatTime(status.limitedUntil)} 恢复</span>}
              {!readOnly && profiles.length > 1 && <>
                <button className="mini-btn" disabled={busy || !i} onClick={() => move(i, -1)} aria-label="上移档案"><ArrowUp size={13} /></button>
                <button className="mini-btn" disabled={busy || i === profiles.length - 1} onClick={() => move(i, 1)} aria-label="下移档案"><ArrowDown size={13} /></button>
              </>}
            </div>
            {controls({ kind: 'profiles', row: p })}
          </div>
          <span className="small" style={{ overflowWrap: 'anywhere' }}>{harness} · {p.provider} · {p.model} · {p.effort || '沿用任务强度'}</span>
          <span className="muted small">{spaces || '全部空间'} · {p.roles?.join('、') || '全部任务类型'} · {p.cacheTtlMs == null ? '默认缓存时长' : `缓存 ${p.cacheTtlMs / 60000} 分钟`}</span>
          <span className="muted small">{p.currency || 'USD'} / 百万 token · 输入 {p.inputPrice ?? 0} · 输出 {p.outputPrice ?? 0} · 缓存读取 {p.cachePrice ?? 0} · 写入 {p.cacheWritePrice ?? p.inputPrice ?? 0}</span>
        </div>;
      })}
      {!profiles.length && <span className="muted small">当前使用执行器的默认连接。{!view.harnesses.length && '尚未加载支持执行档案的执行器。'}</span>}
    </div>
    {editor && <Dialog wide title={(editor.row ? '编辑' : '添加') + (editor.kind === 'providers' ? '服务商' : '执行档案')} onClose={() => !busy && open()}>
      <form className="form" onSubmit={submit}>
        <div className="model-grid">
          <Field label="标识" hint="字母或数字开头，可含点、下划线和短横线。保存后固定。">
            <input name="id" required maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" defaultValue={editor.row?.id} readOnly={!!editor.row} />
          </Field>
          {editor.kind === 'providers' ? <ProviderFields row={editor.row} view={view} /> :
            <ProfileFields row={editor.row} view={view} roles={roles} efforts={efforts} />}
          {!readOnly && editor.row?.enabled === false && <Checkbox name="enabled" label="在配置中启用" />}
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
        <Button type="submit" busy={busy}>保存</Button>
      </form>
    </Dialog>}
  </Card>;
}
