import { useState } from 'react';
import { request } from '../api';
import { Button, Dialog, ErrorNote, Field } from '../components/ui';

export type InviteProvider = { id: string; label: string };
export type Invitation = {
  id: string;
  provider: string;
  displayName: string;
  role: 'member' | 'guest';
  expires: number;
  spaces: { spaceId: string; role: 'member' | 'viewer' }[];
};

export function TeamInvitation({ providers, spaces, onClose, reload }: {
  providers: InviteProvider[];
  spaces: { id: string; name: string }[];
  onClose: () => void;
  reload: () => Promise<void>;
}) {
  const [issued, setIssued] = useState<{ token: string; label: string; expires: number }>();
  const [guest, setGuest] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const available = spaces.filter(s => s.id !== 'private');

  async function create(form: HTMLFormElement) {
    const data = new FormData(form);
    const provider = providers.find(p => p.id === data.get('provider'));
    if (!provider) return setError('请选择登录方式');
    const grants = available.flatMap(({ id }) => {
      const role = data.get('space-' + id);
      return role ? [{ spaceId: id, role }] : [];
    });
    if (!grants.length) return setError('请至少授权一个空间');
    setBusy(true);
    setError('');
    try {
      const result = await request<{ token: string; expires: number }>('/users/invitations', 'POST', {
        provider: provider.id, displayName: data.get('displayName'),
        tenant: data.get('tenant'), subject: String(data.get('subject')).trim() || undefined,
        role: guest ? 'guest' : 'member', spaces: grants,
      });
      setIssued({ ...result, label: provider.label });
      await reload();
    } catch (e: any) {
      setError(e.message || '生成邀请码失败');
    } finally {
      setBusy(false);
    }
  }

  if (issued) return (
    <Dialog key="issued" title="一次性邀请码" onClose={onClose}>
      <div className="form">
        <p>请私下将邀请码交给受邀人。对方在登录页选择「{issued.label}」，完成身份验证后输入此码。</p>
        <Field label="邀请码仅显示这一次" hint={`有效期至 ${new Date(issued.expires).toLocaleString()}`}>
          <input readOnly autoFocus value={issued.token} onFocus={e => e.target.select()} />
        </Field>
        <div className="button-row end"><Button onClick={onClose}>完成</Button></div>
      </div>
    </Dialog>
  );

  return (
    <Dialog key="create" title="邀请外部账号" onClose={() => !busy && onClose()}>
      <form className="form" onSubmit={e => { e.preventDefault(); void create(e.currentTarget); }}>
        <div className="form-grid">
          <Field label="显示名称"><input name="displayName" required autoFocus maxLength={80} /></Field>
          <Field label="登录方式">
            <select name="provider">{providers.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}</select>
          </Field>
          <Field label="租户标识" hint="登录方式未使用租户时留空">
            <input name="tenant" maxLength={256} autoComplete="off" />
          </Field>
          <Field label="外部账号标识（可选）" hint="留空时，该租户内持码者可加入">
            <input name="subject" maxLength={512} autoComplete="off" />
          </Field>
        </div>
        <Field label="角色">
          <select value={guest ? 'guest' : 'member'} onChange={e => setGuest(e.target.value === 'guest')}>
            <option value="member">成员</option>
            <option value="guest">访客（只读）</option>
          </select>
        </Field>
        {available.map(s => (
          <Field key={s.id} label={s.name}>
            <select name={'space-' + s.id} defaultValue="">
              <option value="">无权限</option>
              <option value="viewer">只读</option>
              {!guest && <option value="member">读写</option>}
            </select>
          </Field>
        ))}
        <p className="muted small">邀请码限用一次，24 小时内有效。可在成员页撤销。</p>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div className="button-row end">
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" busy={busy}>生成邀请码</Button>
        </div>
      </form>
    </Dialog>
  );
}
