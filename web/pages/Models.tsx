import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { request } from '../api';
import { Badge, Button, Card, ErrorNote, Facts, Field, Loading, Note } from '../components/ui';
import { useApp } from '../context';
import { ExecutionProfiles } from './ExecutionProfiles';
import type { Tone } from '../format';

type HField = {
  key: string;
  label: string;
  secret?: boolean;
  type?: 'text' | 'number';
  required?: boolean;
  placeholder?: string;
  saved: boolean;
  value?: any;
};

type Harness = {
  id: string;
  label: string;
  description: string;
  main: boolean;
  ready: boolean;
  reason: string | null;
  down: { reason: string; since: string } | null;
  limitedUntil: string | null;
  launch: 'host' | 'container';
  perRole: boolean;
  suggestions: string[];
  models: Record<string, string>;
  connection: { kind: string; fields: HField[] } | null;
  status: Record<string, any>;
};

type View = {
  main: string;
  order: string[];
  harnesses: Harness[];
  efforts: string[];
  roles: { id: string; label: string; effort: string }[];
  recent7d: { executor: string; n: number }[];
  changes?: string[];
};

const EFFORT: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
const ROLE_HINT: Record<string, string> = {
  work: '全部正式对话、@ 提问、动手做事、长任务与旁听转交',
  listen: '群聊旁听（独立轻量会话，默认静默，娱乐时轻插一句或转交 work）',
  light: '后台知识库整理、规则整理等维护任务',
  cli: '成员用命令行发来的请求',
};

function harnessStatus(h: Harness): { label: string; tone: Tone } {
  if (!h.ready) return { label: h.reason || '未配置', tone: 'muted' };
  if (h.down) return { label: `异常：${h.down.reason}`, tone: 'bad' };
  if (h.limitedUntil) {
    const until = new Date(h.limitedUntil).toLocaleString('zh-CN', { hour12: false }).slice(-8, -3);
    return { label: `额度上限（${until} 恢复）`, tone: 'warn' };
  }
  return { label: '可用', tone: 'ok' };
}

function Connection({ h, onSaved }: { h: Harness; onSaved: (v: View) => void }) {
  const [form, setForm] = useState<Record<string, string>>(() =>
    Object.fromEntries((h.connection?.fields || []).map(f => [f.key, f.secret ? '' : String(f.value ?? '')])),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ok, setOk] = useState(false);

  if (!h.connection) return null;
  const save = async () => {
    setBusy(true);
    setError('');
    setOk(false);
    try {
      onSaved(await request<View>(`/harnesses/${h.id}/connection`, 'PUT', form));
      setOk(true);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="harness-connection">
      <summary>模型连接设置</summary>
      <div className="model-grid">
        {h.connection.fields.map(f => (
          <Field key={f.key} label={f.label + (f.required ? '' : '（可选）')}>
            <input
              type={f.secret ? 'password' : f.type === 'number' ? 'number' : 'text'}
              value={form[f.key] ?? ''}
              spellCheck={false}
              placeholder={f.secret && f.saved ? '已保存，留空不改' : f.placeholder || ''}
              onChange={e => setForm({ ...form, [f.key]: e.target.value })}
            />
          </Field>
        ))}
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {ok && <Note tone="ok">连接配置已保存</Note>}
      <div className="button-row">
        <Button small onClick={() => void save()} busy={busy}>保存连接</Button>
      </div>
    </details>
  );
}

export function Models() {
  const { state } = useApp();
  const actor = state.actor;
  const owner = actor?.role === 'owner' && actor.adminView && state.spaces.every(s => actor.writableSpaces.includes(s.id));
  const [v, setV] = useState<View | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [models, setModels] = useState<Record<string, Record<string, string>>>({});
  const [efforts, setEfforts] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (d: View) => {
    setV(d);
    const seen = new Set(d.order);
    // Include any registered harness even if not yet listed in saved order.
    const fullOrder = [...d.order, ...d.harnesses.map(h => h.id).filter(id => !seen.has(id))];
    setOrder(fullOrder);
    setModels(Object.fromEntries(d.harnesses.filter(h => h.perRole).map(h => [h.id, { ...h.models }])));
    setEfforts(Object.fromEntries(d.roles.map(r => [r.id, r.effort])));
  };

  useEffect(() => {
    request<View>('/harnesses').then(load).catch(e => setError(String(e?.message || e)));
  }, []);

  if (error && !v) return <Card title="执行器"><ErrorNote>{error}</ErrorNote></Card>;
  if (!v) return <Card title="执行器"><Loading /></Card>;

  const byId = Object.fromEntries(v.harnesses.map(h => [h.id, h]));
  const move = (i: number, d: number) => {
    const next = [...order];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    setOrder(next);
  };

  const save = async () => {
    setBusy(true);
    setError('');
    setSaved(null);
    try {
      const d = await request<View>('/harnesses', 'PUT', { order, models, efforts });
      load(d);
      setSaved(d.changes || []);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="models">
      {owner && <ExecutionProfiles roles={v.roles} efforts={v.efforts} />}
      <Card
        title="已注册执行器"
        subtitle="按优先级依次选择可用执行器。匹配执行档案的任务只使用对应档案，其他任务使用下方的默认连接。"
      >
        <Facts
          items={[
            ['当前主用', byId[v.main]?.label || v.main],
            ['近 7 天任务', v.recent7d.map(r => `${byId[r.executor]?.label || r.executor} ${r.n}`).join(' · ') || '—'],
          ]}
        />
        <div className="harness-cards">
          {order.map((id, i) => {
            const h = byId[id];
            if (!h) return null;
            const st = harnessStatus(h);
            const isPrimary = id === v.main;
            const isDim = !h.ready || Boolean(h.down);
            return (
              <div
                key={id}
                className={`harness-card${isPrimary ? ' is-primary' : ''}${isDim ? ' is-dim' : ''}`}
              >
                <div className="harness-card-head">
                  <div className="harness-title-group">
                    <span className="harness-rank">{i + 1}</span>
                    <strong>{h.label}</strong>
                    {isPrimary && <Badge tone="info">主用</Badge>}
                    <Badge tone={st.tone} dot>{st.label}</Badge>
                    <Badge>{h.launch === 'host' ? '宿主机' : '容器'}</Badge>
                  </div>
                  <div className="harness-actions">
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => move(i, -1)}
                      disabled={i === 0}
                      title="上移优先级"
                      aria-label="上移优先级"
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => move(i, 1)}
                      disabled={i === order.length - 1}
                      title="下移优先级"
                      aria-label="下移优先级"
                    >
                      <ArrowDown size={13} />
                    </button>
                  </div>
                </div>
                <div className="muted small">{h.description}</div>
                {!h.perRole && (
                  <div className="small">默认模型：<span className="mono">{h.models.work || '（未填写）'}</span></div>
                )}
                <Connection h={h} onSaved={load} />
              </div>
            );
          })}
        </div>
      </Card>

      <Card
        title="按任务类型配置模型与思考强度"
        subtitle="思考强度对全部执行器生效；支持分角色指定模型的执行器可直接在此填写模型名。"
      >
        {v.harnesses.filter(h => h.perRole).map(h => (
          <datalist key={h.id} id={`models-${h.id}`}>
            {h.suggestions.map(m => <option key={m} value={m} />)}
          </datalist>
        ))}
        {v.roles.map(r => (
          <div className="model-row" key={r.id}>
            <div>
              <strong>{r.label}</strong>
              <div className="muted small">{ROLE_HINT[r.id]}</div>
            </div>
            <div className="model-role-models">
              {v.harnesses.filter(h => h.perRole).map(h => (
                <Field key={h.id} label={h.label}>
                  <input
                    list={`models-${h.id}`}
                    value={models[h.id]?.[r.id] || ''}
                    spellCheck={false}
                    onChange={e =>
                      setModels({ ...models, [h.id]: { ...models[h.id], [r.id]: e.target.value } })
                    }
                  />
                </Field>
              ))}
            </div>
            <Field label="思考强度">
              <select value={efforts[r.id]} onChange={e => setEfforts({ ...efforts, [r.id]: e.target.value })}>
                {v.efforts.map(x => (
                  <option key={x} value={x}>{EFFORT[x] || x}（{x}）</option>
                ))}
              </select>
            </Field>
          </div>
        ))}
        {error && <ErrorNote>{error}</ErrorNote>}
        {saved && <Note tone="ok">{saved.length ? `已保存：${saved.join('；')}` : '没有改动'}</Note>}
        <div className="button-row" style={{ marginTop: 12 }}>
          <Button onClick={() => void save()} busy={busy}>保存优先级和模型</Button>
        </div>
        <p className="muted small" style={{ marginTop: 8 }}>模型名需与对应服务商接口一致，填错可能导致任务执行失败。</p>
      </Card>
    </div>
  );
}
