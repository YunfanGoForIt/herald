// Team-mode user, role, and space-membership management page matching the warm-paper design system.
import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, Shield, Trash2 } from 'lucide-react';
import { request } from '../api';
import { useApp } from '../context';
import { Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading } from '../components/ui';
import { PageHeader } from './PageHeader';
import { TeamInvitation, type Invitation, type InviteProvider } from './TeamInvitation';

type UserRole = 'owner' | 'admin' | 'member' | 'guest';
type SpaceRole = 'admin' | 'member' | 'viewer' | 'guest';

interface SpaceMembership {
  spaceId: string;
  role: SpaceRole;
}

interface UserRow {
  id: string;
  username: string | null;
  displayName: string;
  role: UserRole;
  status: 'active' | 'disabled';
  hasPassword: boolean;
  hasTotp: boolean;
  spaces: SpaceMembership[];
  created: string;
  updated: string;
}

interface SpaceSummary {
  id: string;
  name: string;
  kind?: string;
}

const ROLE_LABELS: Record<UserRole, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
  guest: '访客',
};

const SPACE_LABELS: Record<SpaceRole, string> = {
  admin: '空间管理员（读写）',
  member: '读写',
  viewer: '只读',
  guest: '访客（只读）',
};

function effectiveRole(user: UserRow, role: SpaceRole): SpaceRole {
  return user.role === 'guest' ? 'guest' : role;
}

function PasswordField({ optional = false }: { optional?: boolean }) {
  return (
    <Field label={optional ? '初始密码（可选）' : '新密码'} hint={optional ? '14–256 位。留空后可在成员列表设置密码。' : '14–256 位'}>
      <input name="password" type="password" required={!optional} autoFocus={!optional}
        minLength={14} maxLength={256} autoComplete="new-password" />
    </Field>
  );
}

export function Users({ spaces = [] }: { spaces?: SpaceSummary[] }) {
  const { state: { actor } } = useApp();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [providers, setProviders] = useState<InviteProvider[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [inviting, setInviting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [createRole, setCreateRole] = useState<UserRole>('member');
  const [passwordUser, setPasswordUser] = useState<UserRow | null>(null);
  const [dialogError, setDialogError] = useState('');
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [spaceDraft, setSpaceDraft] = useState<Record<string, SpaceRole | ''>>({});

  function openCreate() {
    setCreateRole('member');
    setDialogError('');
    setShowCreate(true);
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await request<{ users: UserRow[]; providers: InviteProvider[]; invitations: Invitation[] }>('/users');
      setUsers(res.users || []);
      setProviders(res.providers || []);
      setInvitations(res.invitations || []);
    } catch (e: any) {
      setError(e.message || '加载成员列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revokeInvitation(invitation: Invitation) {
    if (!confirm(`确定撤销给「${invitation.displayName}」的邀请？`)) return;
    setBusy(true);
    try {
      await request(`/users/invitations/${encodeURIComponent(invitation.id)}`, 'DELETE');
      await load();
    } catch (e: any) {
      setError(e.message || '撤销邀请失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreate(form: HTMLFormElement) {
    const fd = new FormData(form);
    const username = String(fd.get('username') || '').trim();
    const displayName = String(fd.get('displayName') || '').trim() || username;
    const role = String(fd.get('role') || 'member') as UserRole;
    const password = String(fd.get('password') || '');
    const selectedSpaces = fd.getAll('spaceIds').map(x => String(x)).filter(Boolean);
    if (!username) return setDialogError('请输入用户名');
    setBusy(true);
    setDialogError('');
    try {
      await request('/users', 'POST', {
        username,
        displayName,
        role,
        ...(password ? { password } : {}),
        spaces: selectedSpaces.map(spaceId => ({ spaceId, role: role === 'guest' ? 'guest' : 'member' })),
      });
      form.reset();
      setShowCreate(false);
      await load();
    } catch (e: any) {
      setDialogError(e.message || '创建成员失败');
    } finally {
      setBusy(false);
    }
  }

  async function savePassword(form: HTMLFormElement) {
    if (!passwordUser) return;
    const data = new FormData(form);
    if (data.get('password') !== data.get('confirmPassword')) return setDialogError('两次输入的密码不一致');
    setDialogError('');
    setBusy(true);
    try {
      await request(`/users/${encodeURIComponent(passwordUser.id)}`, 'PATCH', { password: data.get('password') });
      form.reset();
      setPasswordUser(null);
      await load();
    } catch (e: any) {
      setDialogError(e.message || '设置密码失败');
    } finally {
      setBusy(false);
    }
  }

  async function toggleStatus(u: UserRow) {
    setBusy(true);
    setError('');
    try {
      await request(`/users/${encodeURIComponent(u.id)}`, 'PATCH', {
        status: u.status === 'active' ? 'disabled' : 'active',
      });
      await load();
    } catch (e: any) {
      setError(e.message || '更新状态失败');
    } finally {
      setBusy(false);
    }
  }

  async function updateRole(u: UserRow, role: UserRole) {
    setBusy(true);
    setError('');
    try {
      await request(`/users/${encodeURIComponent(u.id)}`, 'PATCH', { role });
      await load();
    } catch (e: any) {
      setError(e.message || '更新角色失败');
    } finally {
      setBusy(false);
    }
  }

  async function deleteUser(u: UserRow) {
    if (!confirm(`确定删除成员「${u.displayName || u.username || u.id}」？`)) return;
    setBusy(true);
    setError('');
    try {
      await request(`/users/${encodeURIComponent(u.id)}`, 'DELETE');
      await load();
    } catch (e: any) {
      setError(e.message || '删除成员失败');
    } finally {
      setBusy(false);
    }
  }

  function openSpacesEditor(u: UserRow) {
    setDialogError('');
    setSpaceDraft(Object.fromEntries(u.spaces.map(s => [s.spaceId, effectiveRole(u, s.role)])));
    setEditing(u);
  }

  async function saveSpaces() {
    if (!editing) return;
    setBusy(true);
    setDialogError('');
    try {
      const payload = Object.entries(spaceDraft)
        .filter(([, role]) => Boolean(role))
        .map(([spaceId, role]) => ({ spaceId, role }));
      await request(`/users/${encodeURIComponent(editing.id)}/spaces`, 'PUT', { spaces: payload });
      setEditing(null);
      await load();
    } catch (e: any) {
      setDialogError(e.message || '保存空间权限失败');
    } finally {
      setBusy(false);
    }
  }

  const spaceName = (id: string) => spaces.find(s => s.id === id)?.name || id;

  return (
    <>
      <PageHeader
        title="成员与权限"
        subtitle="管理团队账号、角色及可访问的空间范围。"
        actions={
          <>
            <Button variant="secondary" small onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} />刷新
            </Button>
            {providers.length > 0 && (
              <Button variant="secondary" small onClick={() => setInviting(true)} disabled={busy}>邀请外部账号</Button>
            )}
            <Button small onClick={openCreate} disabled={busy}>
              <Plus size={14} />新增成员
            </Button>
          </>
        }
      />

      {error && <ErrorNote>{error}</ErrorNote>}

      {inviting && <TeamInvitation providers={providers} spaces={spaces} onClose={() => setInviting(false)} reload={load} />}
      {invitations.length > 0 && (
        <Card>
          <h3>待接受的邀请</h3>
          {invitations.map(invitation => (
            <div className="button-row" key={invitation.id}>
              <div style={{ flex: 1 }}>
                {invitation.displayName} · {ROLE_LABELS[invitation.role]} · {invitation.provider}
                <div className="muted small">
                  {invitation.spaces.map(s => `${spaceName(s.spaceId)}（${SPACE_LABELS[s.role]}）`).join('、')}
                  {' · '}{new Date(invitation.expires).toLocaleString()} 到期
                </div>
              </div>
              <Button variant="danger" small disabled={busy} onClick={() => void revokeInvitation(invitation)}>撤销</Button>
            </div>
          ))}
        </Card>
      )}

      <Card>
        {loading ? (
          <Loading text="正在加载成员列表…" />
        ) : users.length === 0 ? (
          <Empty title="暂无成员记录" action={<Button small onClick={openCreate}><Plus size={14} />新增成员</Button>} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>成员</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th>空间权限</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map(u => {
                  const name = u.displayName || u.username || u.id;
                  const initial = Array.from(name.trim())[0]?.toUpperCase() || 'U';
                  const canEdit = actor?.role === 'owner' || actor?.userId === u.id || (u.role !== 'owner' && u.role !== 'admin');
                  const canDelete = u.id !== 'owner' && (actor?.role === 'owner' || (u.role !== 'admin' && u.role !== 'owner'));
                  return (
                    <tr key={u.id} className={u.status === 'disabled' ? 'dim' : undefined}>
                      <td>
                        <div className="user-cell">
                          <span className="user-monogram" aria-hidden="true">{initial}</span>
                          <div>
                            <div style={{ fontWeight: 560 }}>{name}</div>
                            <div className="muted small">
                              {u.username || u.id}{!u.username ? ' · 外部登录' : !u.hasPassword ? ' · 未设密码' : ''}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        {u.role === 'owner' ? (
                          <Badge tone="info"><Shield size={12} />{ROLE_LABELS.owner}</Badge>
                        ) : (
                          <select
                            value={u.role}
                            disabled={busy || !canEdit}
                            aria-label={`${name}的角色`}
                            style={{ width: 'auto', minHeight: 30, padding: '2px 8px' }}
                            onChange={e => void updateRole(u, e.target.value as UserRole)}
                          >
                            <option value="admin">管理员</option>
                            <option value="member">成员</option>
                            <option value="guest">访客</option>
                          </select>
                        )}
                      </td>
                      <td>
                        <Badge tone={u.status === 'active' ? 'ok' : 'muted'} dot>
                          {u.status === 'active' ? '启用' : '停用'}
                        </Badge>
                      </td>
                      <td>
                        {u.role === 'owner' || u.role === 'admin' ? (
                          <span className="muted small">全部空间</span>
                        ) : u.spaces.length === 0 ? (
                          <span className="muted small">未分配</span>
                        ) : (
                          <div className="badge-row">
                            {u.spaces.map(s => (
                              <Badge key={s.spaceId}>{spaceName(s.spaceId)} · {SPACE_LABELS[effectiveRole(u, s.role)]}</Badge>
                            ))}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div className="button-row end">
                          {u.role !== 'owner' && u.role !== 'admin' && (
                            <Button variant="secondary" small disabled={busy} onClick={() => openSpacesEditor(u)}>空间</Button>
                          )}
                          {canEdit && u.username && (u.id !== 'owner' || u.hasTotp) && (
                            <Button variant="secondary" small disabled={busy} onClick={() => { setDialogError(''); setPasswordUser(u); }}>
                              {u.hasPassword ? '重设密码' : '设置密码'}
                            </Button>
                          )}
                          {canEdit && u.id !== 'owner' && (
                            <Button variant="secondary" small disabled={busy} onClick={() => void toggleStatus(u)}>
                              {u.status === 'active' ? '停用' : '启用'}
                            </Button>
                          )}
                          {canDelete && (
                            <Button variant="danger" small disabled={busy} onClick={() => void deleteUser(u)} title="删除成员">
                              <Trash2 size={13} />
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {showCreate && (
        <Dialog title="新增团队成员" onClose={() => !busy && setShowCreate(false)}>
          <form className="form" onSubmit={e => { e.preventDefault(); void handleCreate(e.currentTarget); }}>
            <div className="form-grid">
              <Field label="用户名">
                <input name="username" required maxLength={64} placeholder="alice" autoFocus />
              </Field>
              <Field label="显示名称">
                <input name="displayName" maxLength={80} placeholder="Alice" />
              </Field>
              <Field label="角色">
                <select name="role" value={createRole} onChange={e => setCreateRole(e.target.value as UserRole)}>
                  <option value="admin">管理员</option>
                  <option value="member">成员</option>
                  <option value="guest">访客（只读）</option>
                </select>
              </Field>
              <PasswordField optional />
            </div>
            {createRole === 'admin' ? <p className="muted small">管理员可以访问全部空间。</p> : spaces.length > 0 && (
              <div className="field">
                <span className="field-label">默认授权空间</span>
                <div className="chips">
                  {spaces.map(s => (
                    <label key={s.id} className="checkbox" style={{ padding: '4px 8px' }}>
                      <input type="checkbox" name="spaceIds" value={s.id} />
                      <span>{s.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            {dialogError && <div role="alert"><ErrorNote>{dialogError}</ErrorNote></div>}
            <div className="button-row end">
              <Button variant="ghost" disabled={busy} onClick={() => setShowCreate(false)}>取消</Button>
              <Button type="submit" busy={busy}>创建成员</Button>
            </div>
          </form>
        </Dialog>
      )}

      {passwordUser && (
        <Dialog title={`${passwordUser.hasPassword ? '重设' : '设置'}「${passwordUser.displayName || passwordUser.username}」的密码`}
          onClose={() => !busy && setPasswordUser(null)}>
          <form className="form" onSubmit={e => { e.preventDefault(); void savePassword(e.currentTarget); }}>
            <p className="muted small">保存后，该账号在所有设备上都需重新登录。</p>
            <input name="username" readOnly hidden value={passwordUser.username || ''} autoComplete="username" />
            <PasswordField />
            <Field label="确认新密码">
              <input name="confirmPassword" type="password" required minLength={14} maxLength={256} autoComplete="new-password" />
            </Field>
            {dialogError && <div role="alert"><ErrorNote>{dialogError}</ErrorNote></div>}
            <div className="button-row end">
              <Button variant="ghost" disabled={busy} onClick={() => setPasswordUser(null)}>取消</Button>
              <Button type="submit" busy={busy}>保存密码</Button>
            </div>
          </form>
        </Dialog>
      )}

      {editing && (
        <Dialog title={`配置「${editing.displayName || editing.username}」的空间权限`} onClose={() => !busy && setEditing(null)}>
          <div className="form">
            {editing.role === 'guest' && <p className="muted small">访客只能查看已分配的空间。</p>}
            {spaces.length === 0 ? (
              <p className="muted small">当前没有可配置的空间。</p>
            ) : (
              spaces.map(s => (
                <div key={s.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <span>{s.name} <small className="muted">({s.id})</small></span>
                  <select
                    value={spaceDraft[s.id] || ''}
                    aria-label={`${s.name}的空间权限`}
                    style={{ width: 'auto', minWidth: 160 }}
                    onChange={e => {
                      const role = e.target.value as SpaceRole | '';
                      setSpaceDraft(prev => ({ ...prev, [s.id]: role }));
                    }}
                  >
                    <option value="">无权限</option>
                    {editing.role === 'guest' ? (
                      <option value="guest">{SPACE_LABELS.guest}</option>
                    ) : (
                      Object.entries(SPACE_LABELS).map(([role, label]) => <option key={role} value={role}>{label}</option>)
                    )}
                  </select>
                </div>
              ))
            )}
            {dialogError && <div role="alert"><ErrorNote>{dialogError}</ErrorNote></div>}
            <div className="button-row end">
              <Button variant="ghost" disabled={busy} onClick={() => setEditing(null)}>取消</Button>
              <Button busy={busy} onClick={() => void saveSpaces()}>保存权限</Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

export default Users;
