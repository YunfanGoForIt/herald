import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { AlertCircle, CheckCircle2, Menu, X } from 'lucide-react';
import { api, setUnauthorizedHandler } from './api';
import { brand, initSavedTheme, setBrand } from './brand';
import { AppContext, useApp, hasAdminView, type AppContextValue } from './context';
import { useAppState, useRoute } from './hooks';
import { readTaskView, taskSearch } from './lib/task-view';
import { createChatDrafts, type ChatDrafts } from './lib/chat-drafts';
import { connectionSummary, normalizeSpaces } from './scenes';
import { GLOBAL_PAGES, Sidebar } from './components/Sidebar';
import { NewTaskDialog } from './components/NewTaskDialog';
import { TaskDetail } from './components/TaskDetail';
import { Button, Dialog, Field, Loading, useBusy } from './components/ui';
import { Login, type AuthProviderOption } from './pages/Login';
import { Overview } from './pages/Overview';
import { Tasks } from './pages/Tasks';
import { Scene } from './pages/Scene';
import { Usage } from './pages/Usage';
import { applyExtensionTheme, extensionAuth, extensionNavOverrides, extensionPages, extensionSlots } from './extensions';

// Lazy-loaded heavy pages.
const Chat = lazy(() => import('./pages/Chat'));
const Knowledge = lazy(() => import('./pages/Knowledge'));
const Collab = lazy(() => import('./pages/Collab'));
const System = lazy(() => import('./pages/System'));
const Users = lazy(() => import('./pages/Users'));
const SettingsShell = lazy(() => import('./pages/SettingsShell'));

interface AuthState {
  initialized: boolean;
  authenticated: boolean;
  feishu?: boolean;
  mode?: 'personal' | 'team';
  providers?: AuthProviderOption[];
  loginExtensions?: string[];
  actor?: { userId: string; displayName?: string; role?: string; isOwner?: boolean } | null;
}

interface Toast {
  id: number;
  text: string;
  error?: boolean;
}

export function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authError, setAuthError] = useState('');
  const authAttempt = useRef(0);

  const refreshAuth = useCallback(() => {
    const attempt = ++authAttempt.current;
    setAuthError('');
    setAuth(null);
    api.authStatus()
      .then(a => {
        if (attempt !== authAttempt.current) return;
        if (!a || typeof a.authenticated !== 'boolean' || typeof a.initialized !== 'boolean') {
          throw new Error('未收到有效的登录状态');
        }
        setBrand(a);
        setAuth(a);
      })
      .catch(e => {
        if (attempt === authAttempt.current) setAuthError(e.message || '暂时无法连接服务');
      });
  }, []);

  useEffect(() => {
    initSavedTheme();
    setUnauthorizedHandler(() =>
      setAuth(a => ({ initialized: true, authenticated: false, feishu: a?.feishu, mode: a?.mode, providers: a?.providers, loginExtensions: a?.loginExtensions })),
    );
    refreshAuth();
  }, [refreshAuth]);

  if (authError) {
    return (
      <div className="login">
        <div className="login-card">
          <h1>无法获取登录状态</h1>
          <p className="muted" role="alert">{authError}</p>
          <Button onClick={refreshAuth}>重新连接</Button>
        </div>
      </div>
    );
  }
  if (!auth) return <div className="splash" role="status">{`正在连接 ${brand.agent}…`}</div>;
  if (!auth.authenticated) {
    const CustomLogin = auth.initialized && extensionAuth(null, auth.loginExtensions).loginPage;
    if (CustomLogin) {
      return (
        <CustomLogin
          initialized={auth.initialized}
          feishu={!!auth.feishu}
          onDone={refreshAuth}
        />
      );
    }
    return (
      <Login
        initialized={auth.initialized}
        feishu={!!auth.feishu}
        mode={auth.mode || 'personal'}
        providers={auth.providers || []}
        loginExtensions={auth.loginExtensions}
        onDone={refreshAuth}
      />
    );
  }
  return (
    <Console
      auth={auth}
      onLogout={() =>
        setAuth(a => ({ initialized: true, authenticated: false, feishu: a?.feishu, mode: a?.mode, providers: a?.providers, loginExtensions: a?.loginExtensions }))
      }
    />
  );
}

function Console({ auth, onLogout }: { auth: AuthState; onLogout: () => void }) {
  const { state, error, online, refresh } = useAppState(true);
  const [route, go] = useRoute();
  const lastTaskSearch = useRef('');
  const navigate = useCallback((path: string) => {
    if (route.page === 'tasks') lastTaskSearch.current = taskSearch(readTaskView(window.location.hash));
    go(path === 'tasks' ? path + lastTaskSearch.current : path);
  }, [go, route.page]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [chatDrafts] = useState(createChatDrafts);
  const [overlayTask, setOverlayTask] = useState<string | null>(null);
  const taskId = route.page === 'tasks' ? route.id : overlayTask;
  const openedFromList = useRef(false);
  const [newTaskFor, setNewTaskFor] = useState<string | null | undefined>(undefined);
  const [newScene, setNewScene] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(0);

  useEffect(() => {
    setOverlayTask(null);
    if (route.page !== 'tasks' || !route.id) openedFromList.current = false;
  }, [route.page, route.id]);

  useEffect(() => setMenuOpen(false), [route.page, route.id]);

  useEffect(() => {
    if (!state) return;
    return applyExtensionTheme(state);
  }, [state]);

  const toast = useCallback((text: string, isError = false) => {
    const id = ++toastId.current;
    setToasts(list => [...list, { id, text, error: isError }]);
    window.setTimeout(() => setToasts(list => list.filter(t => t.id !== id)), isError ? 8000 : 3500);
  }, []);

  const run = useCallback(async (action: () => Promise<unknown>, success?: string) => {
    try {
      await action();
      if (success) toast(success);
      void refresh();
      return true;
    } catch (e: any) {
      toast(e.message || '操作失败', true);
      return false;
    }
  }, [refresh, toast]);

  const context = useMemo<AppContextValue | null>(() => {
    if (!state) return null;
    const spaces = normalizeSpaces(state);
    const names = new Map(spaces.map(s => [s.id, s.name]));
    return {
      state,
      spaces,
      connections: connectionSummary(state, spaces),
      spaceName: id => (id ? names.get(id) || id : '—'),
      refresh,
      navigate,
      run,
      openTask: id => {
        if (route.page !== 'tasks') return setOverlayTask(id);
        openedFromList.current = !route.id;
        navigate('tasks/' + encodeURIComponent(id) + taskSearch(readTaskView(window.location.hash)));
      },
      newTask: spaceId => setNewTaskFor(spaceId ?? null),
    };
  }, [state, refresh, navigate, run, route.page, route.id]);

  if (!context) {
    return <div className="splash">{error || '正在读取工作空间…'}</div>;
  }

  const closeTask = () => {
    if (route.page !== 'tasks') return setOverlayTask(null);
    if (openedFromList.current) window.history.back();
    else navigate('tasks');
  };

  const canManageUsers = Boolean(
    hasAdminView(context.state) && auth.mode === 'team'
    && (auth.actor?.isOwner || auth.actor?.role === 'owner' || auth.actor?.role === 'admin'),
  );

  const navOverrides = extensionNavOverrides(context.state);
  const extPages = extensionPages(context.state);
  const activePage = route.page || navOverrides.defaultPage || 'overview';
  const topbarRight = extensionSlots(context.state, 'topbarRight');
  const isBleed = activePage === 'chat' || activePage === 'settings';
  const pageTitle = activePage === 'scene'
    ? context.spaceName(route.id)
    : extPages.find(p => p.id === activePage)?.label
      || navOverrides.rename[activePage]
      || GLOBAL_PAGES.find(p => p.id === activePage)?.label
      || '总览';

  const handleLogout = () => run(async () => { await api.logout(); onLogout(); });

  return (
    <AppContext.Provider value={context}>
      <div className="layout">
        <Sidebar
          current={activePage}
          sceneId={route.id}
          open={menuOpen}
          online={online}
          canManageUsers={canManageUsers}
          onNavigate={(path: string) => { setMenuOpen(false); navigate(path); }}
          onNewScene={() => setNewScene(true)}
          onLogout={handleLogout}
        />
        {menuOpen && <div className="scrim" onClick={() => setMenuOpen(false)} />}
        <main className={isBleed ? 'main main-locked' : 'main'}>
          <header className="topbar">
            <button type="button" className="icon-btn" aria-label="菜单" onClick={() => setMenuOpen(!menuOpen)}>
              {menuOpen ? <X size={20} /> : <Menu size={20} />}
            </button>
            <strong>{pageTitle}</strong>
            {topbarRight.length > 0 && (
              <div className="topbar-right">
                {topbarRight.map((Slot, i) => <Slot key={i} />)}
              </div>
            )}
            <span className={online ? 'live live-on' : 'live'} />
          </header>
          {error && <div className="note note-bad page-note"><AlertCircle size={16} />{error}</div>}
          <div className={isBleed ? 'content content-bleed' : 'content'}>
            <PageErrorBoundary key={activePage === 'tasks' ? activePage : `${activePage}:${route.id || ''}`} page={activePage}>
              <Suspense fallback={<div style={{ padding: 24 }}><Loading /></div>}>
                <Page
                  chatDrafts={chatDrafts}
                  page={activePage}
                  id={route.id}
                  online={online}
                  canManageUsers={canManageUsers}
                  onLogout={handleLogout}
                />
              </Suspense>
            </PageErrorBoundary>
          </div>
        </main>
      </div>

      {taskId && <TaskDetail key={taskId} taskId={taskId} onClose={closeTask} />}
      {newTaskFor !== undefined && <NewTaskDialog spaceId={newTaskFor ?? undefined} onClose={() => setNewTaskFor(undefined)} />}
      {newScene && <NewSceneDialog onClose={() => setNewScene(false)} />}

      <div className="toasts" aria-live="polite">
        {toasts.map(t => (
          <div key={t.id} className={t.error ? 'toast toast-error' : 'toast'}>
            {t.error ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </AppContext.Provider>
  );
}

class PageErrorBoundary extends Component<{ page: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    fetch('/api/client-log', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        page: this.props.page,
        message: String(error?.message || error),
        stack: String(info?.componentStack || error?.stack || ''),
      }),
    }).catch(() => {});
  }

  render() {
    if (this.state.error) {
      return (
        <div className="card" role="alert" style={{ margin: 20 }}>
          <div className="card-body">
            <h3>页面渲染出错</h3>
            <p className="muted small">{String(this.state.error.message || this.state.error)}</p>
            <div className="button-row">
              <Button variant="secondary" onClick={() => this.setState({ error: null })}>重试</Button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function Page({
  chatDrafts,
  page,
  id,
  online,
  canManageUsers,
  onLogout,
}: {
  page: string;
  chatDrafts: ChatDrafts;
  id?: string;
  online: boolean;
  canManageUsers: boolean;
  onLogout: () => void;
}) {
  const { state, spaces, navigate } = useApp();
  const extPage = extensionPages(state).find(p => p.id === page);
  if (extPage) return <extPage.component id={id} />;

  if (page === 'users' && !canManageUsers) return <Overview />;
  if (!hasAdminView(state) && ['settings', 'system', 'usage', 'collab'].includes(page)) return <Overview />;
  switch (page) {
    case 'chat':
      return <Chat drafts={chatDrafts} defaultSpaceId={spaces[0]?.id || 'private'} />;
    case 'settings':
      return (
        <SettingsShell
          activeKey={id || 'appearance'}
          online={online}
          canManageUsers={canManageUsers}
          onSelect={k => navigate(`settings/${encodeURIComponent(k)}`)}
          onBack={() => navigate('chat')}
          onLogout={onLogout}
        />
      );
    case 'users':
      return <Users spaces={spaces} />;
    case 'tasks':
      return <Tasks />;
    case 'knowledge':
      return <Knowledge key={id || 'all'} initialSpace={id} />;
    case 'collab':
      return <Collab />;
    case 'usage':
      return <Usage />;
    case 'system':
      return <System section={id as any} />;
    case 'scene':
      return <Scene id={id} />;
    case 'overview':
      return <Overview />;
    default: {
      const def = extensionNavOverrides(state).defaultPage;
      const fallbackPage = def && def !== page ? extensionPages(state).find(p => p.id === def) : null;
      if (fallbackPage) return <fallbackPage.component id={id} />;
      return <Overview />;
    }
  }
}

function NewSceneDialog({ onClose }: { onClose: () => void }) {
  const { state, run, navigate } = useApp();
  const platforms = state?.platforms ?? [];
  const [busy, wrap] = useBusy();
  return (
    <Dialog title="新建公司空间" onClose={onClose}>
      <form
        className="form"
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const platform = String(f.get('platform') || '');
          void wrap(async () => {
            let id = '';
            const ok = await run(async () => { id = (await api.createSpace(String(f.get('name')), platform)).id; }, '空间已创建');
            if (ok) {
              onClose();
              if (id) navigate('scene/' + id);
            }
          });
        }}
      >
        <p className="muted">公司空间有独立的资料、上下文和执行环境。创建后在空间页配置机器人。</p>
        <Field label="名称"><input name="name" required maxLength={60} autoFocus /></Field>
        {platforms.length ? (
          <Field label="聊天平台" hint="决定这个空间用哪种机器人，创建后不可更改。">
            <select name="platform" defaultValue={platforms[0].id}>
              {platforms.map(p => <option key={p.id} value={p.id} title={p.description}>{p.label}</option>)}
            </select>
          </Field>
        ) : (
          <p className="muted">服务端没有加载可以建空间的聊天通道。</p>
        )}
        <div className="button-row end">
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button type="submit" busy={busy} disabled={!platforms.length}>创建</Button>
        </div>
      </form>
    </Dialog>
  );
}
