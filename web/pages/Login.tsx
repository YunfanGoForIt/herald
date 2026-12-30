import { useState } from 'react';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { api } from '../api';
import { brand, tagline } from '../brand';
import { extensionAuth } from '../extensions';
import { AgentAvatar } from '../components/Logo';
import { Button, ErrorNote, Field } from '../components/ui';

type AuthStatus = Awaited<ReturnType<typeof api.authStatus>>;
type LoginProps = Pick<AuthStatus, 'initialized' | 'feishu' | 'mode' | 'providers' | 'pendingClaim' | 'passwordlessOwner' | 'loginExtensions'> & {
  onDone: () => void;
};

function ClaimForm({ claim, onDone }: { claim: NonNullable<AuthStatus['pendingClaim']>; onDone: () => void }) {
  const owner = claim.kind === 'owner';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function finish(token?: string) {
    setBusy(true);
    setError('');
    try {
      if (token === undefined) await api.cancelClaim();
      else await api.claimIdentity(token);
      onDone();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h1>{owner ? '认领管理员账号' : '加入团队'}</h1>
      <p className="muted">已通过「{claim.label}」验证。{owner ? '输入初始化令牌，将该身份绑定为管理员。' : '输入管理员提供的邀请码以绑定团队账号。'}</p>
      {error && <div role="alert"><ErrorNote>{error}</ErrorNote></div>}
      <form className="form" onSubmit={e => {
        e.preventDefault();
        void finish(String(new FormData(e.currentTarget).get('token') || '').trim());
      }}>
        <Field label={owner ? '初始化令牌' : '邀请码'} hint={owner ? '在服务器的 <数据目录>/control/setup-token 里' : undefined}>
          <input name="token" type="password" autoComplete="off" required autoFocus />
        </Field>
        <Button type="submit" busy={busy}>{owner ? '确认认领' : '接受邀请'}<ArrowRight size={15} /></Button>
        <button type="button" className="link-button" disabled={busy} onClick={() => void finish()}>取消并返回</button>
      </form>
    </>
  );
}

/** Calm warm-paper sign-in card: dynamic providers, Feishu SSO, plugin loginExtras, and password/TOTP flow. */
export function Login({ pendingClaim, ...props }: LoginProps) {
  return (
    <div className="login">
      <div className="login-card">
        <div className="login-identity">
          <AgentAvatar size={54} name={brand.agent} />
          <div className="login-identity-text">
            <strong>{brand.agent}</strong>
            <small>{tagline()}</small>
          </div>
        </div>

        {pendingClaim ? <ClaimForm claim={pendingClaim} onDone={props.onDone} /> : <Credentials {...props} />}
        {props.mode !== 'team' && <small className="login-foot"><ShieldCheck size={13} />仅本人管理 · 不开放注册</small>}
      </div>
    </div>
  );
}

function Credentials({
  initialized,
  feishu,
  mode = 'personal',
  providers = [],
  passwordlessOwner,
  loginExtensions,
  onDone,
}: LoginProps) {
  const isTeam = mode === 'team';
  const allowPassword = !initialized || isTeam || !passwordlessOwner;
  const available = initialized ? providers : providers.filter(p => p.ownerClaim);
  const hasExternal = (initialized && feishu) || available.length > 0;
  const [setup, setSetup] = useState<{ qr: string; secret: string } | null>(null);
  const [recovery, setRecovery] = useState<string[] | null>(null);
  const [error, setError] = useState(() => new URLSearchParams(location.search).get('login_error') || '');
  const [password, setPassword] = useState(!hasExternal && allowPassword);
  const [busy, setBusy] = useState(false);

  const loginExtras = extensionAuth(null, loginExtensions).loginExtras;
  const title = recovery ? '保存恢复码' : setup ? '绑定动态验证码' : initialized ? `登录 ${brand.agent}` : `初始化 ${brand.agent}`;
  const intro = recovery
    ? '恢复码只显示这一次，每个只能用一次。请存进密码管理器。'
    : setup
      ? '用身份验证器扫描二维码，在 10 分钟内输入六位验证码。'
      : initialized
        ? (password
          ? (isTeam ? '使用团队账号密码（及动态验证码）登录。' : '使用管理员密码和动态验证码登录（备用方式）。')
          : (hasExternal ? '选择登录方式进入工作台。' : '登录服务暂不可用。'))
        : password ? '创建唯一的管理员账号，下一步绑定动态验证码。' : '先验证身份，再使用服务器上的初始化令牌认领管理员账号。';

  async function submit(form: HTMLFormElement) {
    const data = Object.fromEntries(new FormData(form)) as Record<string, string>;
    setBusy(true);
    setError('');
    try {
      if (setup) setRecovery((await api.setupFinish(data.code)).recovery);
      else if (initialized) {
        await api.login({ username: data.username, password: data.password, code: data.code });
        onDone();
      } else {
        setSetup(await api.setup({ username: data.username, password: data.password, setupToken: data.setupToken }));
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>{title}</h1>
      <p className="muted">{intro}</p>
      {error && <div role="alert"><ErrorNote>{error}</ErrorNote></div>}
      {error.includes('还没绑定') && !password && allowPassword && (
        <p className="muted small">
          绑定要在登录后进行：先
          <button type="button" className="link-button" onClick={() => setPassword(true)}>用密码和动态验证码登录</button>
          ，再到「设置 → 账号与安全」绑定飞书登录。
        </p>
      )}

      {recovery ? (
        <>
          <div className="recovery">{recovery.map(c => <code key={c}>{c}</code>)}</div>
          <Button onClick={onDone}>已保存，进入工作台<ArrowRight size={15} /></Button>
        </>
      ) : !password ? (
        <div className="form">
          {available.map(p => (
            <Button key={p.id} onClick={() => { location.href = p.startUrl; }}>
              {p.label}{initialized && p.teamInvite && ' · 可接受邀请'}<ArrowRight size={15} />
            </Button>
          ))}
          {initialized && feishu && (
            <Button
              variant={providers.length > 0 ? 'secondary' : 'primary'}
              onClick={() => { location.href = '/api/auth/feishu/start?purpose=dashboard'; }}
            >
              用飞书登录<ArrowRight size={15} />
            </Button>
          )}
          {allowPassword ? (
            <button type="button" className="link-button" onClick={() => setPassword(true)}>
              {!initialized ? '改用账号密码初始化' : isTeam ? '改用账号密码登录' : '改用密码和动态验证码'}
            </button>
          ) : <p className="muted small">账号通过外部身份登录。若无法登录，请恢复原登录服务或联系部署管理员。</p>}
        </div>
      ) : (
        <form key={setup ? 'totp' : 'credentials'} className="form" onSubmit={e => { e.preventDefault(); void submit(e.currentTarget); }}>
          {setup ? (
            <>
              <img className="qr" src={setup.qr} alt="动态验证码二维码" />
              <details>
                <summary>无法扫码？手动输入密钥</summary>
                <code className="secret">{setup.secret}</code>
              </details>
              <Field label="六位验证码">
                <input name="code" inputMode="numeric" pattern="[0-9]{6}" required autoComplete="one-time-code" autoFocus />
              </Field>
            </>
          ) : (
            <>
              {!initialized && (
                <Field label="初始化令牌" hint="在服务器的 <数据目录>/control/setup-token 里">
                  <input name="setupToken" type="password" required autoComplete="off" />
                </Field>
              )}
              <Field label="用户名">
                <input name="username" required maxLength={64} autoComplete="username" autoFocus />
              </Field>
              <Field label="密码" hint={initialized ? undefined : '至少 14 位'}>
                <input
                  name="password"
                  type="password"
                  required
                  minLength={initialized ? 1 : 14}
                  maxLength={256}
                  autoComplete={initialized ? 'current-password' : 'new-password'}
                />
              </Field>
              {initialized && (
                <Field label={isTeam ? '动态验证码或恢复码（如已绑定）' : '动态验证码或恢复码'}>
                  <input name="code" required={!isTeam} autoComplete="one-time-code" />
                </Field>
              )}
            </>
          )}
          <Button type="submit" busy={busy}>
            {setup ? '完成初始化' : initialized ? '登录' : '继续'}
            <ArrowRight size={15} />
          </Button>
          {setup && (
            <button type="button" className="link-button" disabled={busy}
              onClick={() => { setError(''); setSetup(null); }}>
              重新开始初始化
            </button>
          )}
          {hasExternal && !setup && (
            <button type="button" className="link-button" onClick={() => setPassword(false)}>
              返回其他登录方式
            </button>
          )}
        </form>
      )}

      {loginExtras.length > 0 && (
        <div className="login-extras">
          {loginExtras.map((Extra, i) => <Extra key={i} />)}
        </div>
      )}
    </>
  );
}
