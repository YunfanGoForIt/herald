import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import {api, useApp, Badge, Button, ErrorNote, Facts, Field, useBusy, ConnectorCard, type ClaudeLogin} from '../../../web/sdk';
const WAITING = ['starting', 'waiting_for_login'];

/** Antigravity (agy) account card on the private scene (connector id 'antigravity'). */
function AntigravityConnector() {
  const { state, run, refresh } = useApp();
  const x: any = state.harnesses?.find(h => h.id === 'antigravity')?.status || {};
  const [started, setStarted] = useState<ClaudeLogin | null>(null);
  const [busy, wrap] = useBusy();
  const serverIsThisLogin = !!started && !!x.login?.started && Date.parse(x.login.started) >= (started.clickedAt || 0) - 60000;
  const login = started && !serverIsThisLogin && WAITING.includes(started.phase) ? started : x.login;
  const waiting = WAITING.includes(login?.phase || '');

  useEffect(() => {
    if (!waiting) return;
    const t = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(t);
  }, [waiting, refresh]);

  return (
    <ConnectorCard space="private" connector="antigravity" description="Google Antigravity（agy）订阅登录，仅用于飞书指定或兜底，不接 herald ask。">
      <Facts items={[
        ['登录', x.agyAuthenticated ? <Badge tone="ok">已登录</Badge> : <Badge tone="warn">未登录</Badge>],
        ['版本', x.agyInstalled === false ? '未安装' : x.agyVersion || '—'],
      ]} />

      <div className="subsection">
        <h3>{x.agyAuthenticated ? '重新登录' : '登录 Google 账号'}</h3>
        <div className="button-row">
          <Button
            small
            variant={x.agyAuthenticated ? 'secondary' : 'primary'}
            busy={busy || login?.phase === 'starting'}
            onClick={() => wrap(() => run(async () => setStarted({ ...(await api.agyLogin()), clickedAt: Date.now() }), '已发起登录'))}
          >
            发起 Google 登录
          </Button>
          {waiting && <span className="muted small">等待登录完成…</span>}
        </div>
        {login?.url && waiting && (
          <div className="auth-box">
            <a className="link" href={login.url} target="_blank" rel="noreferrer">打开 Google 登录页<ExternalLink size={13} /></a>
            <form
              className="inline-form"
              onSubmit={e => {
                e.preventDefault();
                const form = e.currentTarget;
                const code = String(new FormData(form).get('code'));
                void run(async () => {
                  await api.agyLoginCode(code);
                  form.reset();
                }, '授权码已提交');
              }}
            >
              <Field label="登录页给出的授权码">
                <input name="code" type="password" required autoComplete="off" />
              </Field>
              <Button type="submit">完成登录</Button>
            </form>
          </div>
        )}
        {login?.error && <ErrorNote>{login.error}</ErrorNote>}
      </div>
    </ConnectorCard>
  );
}

export default { connectors: { antigravity: () => <AntigravityConnector /> } };
