import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft, BarChart3, Check, ChevronRight, Cpu, HardDriveDownload, KeyRound, Layers,
  LayoutDashboard, ListChecks, LogOut, MessagesSquare, Palette, PanelLeft, Plug, Plus, Puzzle,
  ScrollText, Search, ShieldCheck, Users as UsersIcon, X, type LucideIcon,
} from 'lucide-react';
import { applyTheme, brand, getSavedTheme, isTeam, THEMES, type ThemeId } from '../brand';
import { useApp, hasAdminView } from '../context';
import { countSpaceProblems } from '../lib/spaces-nav';
import { taskAttention } from '../lib/task-view';
import { extensionAuth, extensionSettingsTabs } from '../extensions';
import { AgentAvatar } from '../components/Logo';
import { sceneIcon } from '../components/Sidebar';
import { Button, Card, Empty } from '../components/ui';
import { FeishuLoginCard, PreferencesCard } from '../connectors/SettingsConnectors';
import { sceneHealth } from '../scenes';
import { PageHeader } from './PageHeader';
import { Overview } from './Overview';
import { Scene } from './Scene';
import { Tasks } from './Tasks';
import Collab from './Collab';
import { Usage } from './Usage';
import { Users } from './Users';
import System, { type SystemSection } from './System';
import { createTranslator, getLocale } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

export type SettingsKey =
  | 'appearance'
  | 'account'
  | 'users'
  | 'spaces'
  | 'models'
  | 'secrets'
  | 'mcp'
  | 'skills'
  | 'backup'
  | 'overview'
  | 'tasks'
  | 'collab'
  | 'usage'
  | 'events'
  | (string & {});

interface SettingsNavItem {
  key: SettingsKey;
  label: string;
  icon: LucideIcon;
  keywords: string;
}

interface SettingsNavGroup {
  id: string;
  label: string;
  items: SettingsNavItem[];
}

const SYSTEM_SECTIONS = new Set<string>(['models', 'secrets', 'mcp', 'skills', 'backup', 'events']);

export function resolveSettingsKey(page: string, id?: string): SettingsKey {
  if (page === 'settings') return id || 'appearance';
  if (page === 'system') return id || 'backup';
  return 'appearance';
}

function AppearanceView() {
  const [theme, setTheme] = useState<ThemeId>(() => getSavedTheme());
  const selectTheme = (next: ThemeId) => {
    setTheme(next);
    applyTheme(next);
  };

  return (
    <>
      <PageHeader title={tr('appearance')} subtitle={tr('appearanceHelp')} />
      <Card title={tr('agentIdentity')}>
        <div className="user-cell">
          <AgentAvatar size={56} name={brand.agent} online />
          <div>
            <strong style={{ fontSize: 16 }}>{brand.agent}</strong>
            <div className="muted small">
              {brand.owner ? tr('ownerName', { name: brand.owner }) : tr('agentConsole')} · {tr('zoneLabel', { zone: brand.timeZone })}
            </div>
          </div>
        </div>
      </Card>
      <Card title={tr('theme')} subtitle={tr('themeHelp')}>
        <div className="theme-grid" role="radiogroup" aria-label={tr('theme')}>
          {THEMES.map(preset => {
            const active = theme === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={active ? 'theme-swatch active' : 'theme-swatch'}
                onClick={() => selectTheme(preset.id)}
              >
                <span
                  className="theme-mini"
                  style={{ background: preset.bg, borderColor: preset.dark ? '#38342E' : '#E3DDD4' }}
                >
                  <span className="theme-mini-rail" style={{ background: preset.surface }} />
                  <span className="theme-mini-body">
                    <span className="theme-mini-b1" style={{ background: preset.dark ? '#2B2925' : '#EFECE6' }} />
                    <span className="theme-mini-b2" style={{ background: preset.bubble }} />
                    <span className="theme-mini-dot" style={{ background: preset.accent }} />
                  </span>
                </span>
                <span className="theme-swatch-foot">
                  <span>{preset.name}</span>
                  {active && <Check size={13} />}
                </span>
              </button>
            );
          })}
        </div>
      </Card>
    </>
  );
}

function AccountView() {
  const { state } = useApp();
  const { accountCards } = extensionAuth(state);
  return (
    <>
      <PageHeader title={tr('account')} subtitle={tr('accountHelp')} />
      <div className="connectors">
        <FeishuLoginCard />
        <PreferencesCard />
        {accountCards.map((AccountCard, i) => <AccountCard key={i} />)}
      </div>
    </>
  );
}

function SpacesSettingsView({ onNewScene }: { onNewScene?: (onCreated?: (id: string) => void) => void }) {
  const { state, spaces, connections } = useApp();
  const [selectedId, setSelectedId] = useState<string>(() => spaces[0]?.id || '');

  useEffect(() => {
    if (spaces.length === 0) {
      if (selectedId) setSelectedId('');
      return;
    }
    if (!spaces.some(s => s.id === selectedId)) {
      setSelectedId(spaces[0].id);
    }
  }, [spaces, selectedId]);

  const activeSpace = spaces.find(s => s.id === selectedId) || null;

  return (
    <>
      <PageHeader
        title={tr('spacesNav')}
        subtitle={tr('spacesHelp')}
        actions={hasAdminView(state) && onNewScene ? (
          <Button small onClick={() => onNewScene(id => setSelectedId(id))}>
            <Plus size={14} />{tr('newWorkspaceBtn')}
          </Button>
        ) : undefined}
      />
      {spaces.length === 0 ? (
        <Card><Empty title={tr('noSpaces')} /></Card>
      ) : (
        <>
          <div className="chips" aria-label={tr('spacesNav')}>
            {spaces.map(s => {
              const Icon = sceneIcon(s);
              const tone = s.connectors.length > 0 ? sceneHealth(s, connections) : null;
              const active = s.id === selectedId;
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={active}
                  className={active ? 'chip chip-space active' : 'chip chip-space'}
                  onClick={() => setSelectedId(s.id)}
                >
                  <Icon size={13} />
                  {s.name}
                  {tone && (tone === 'bad' || tone === 'warn') && <i className={`health-dot ${tone}`} />}
                </button>
              );
            })}
          </div>
          {activeSpace && <Scene id={activeSpace.id} embedded />}
        </>
      )}
    </>
  );
}

export function SettingsShell({
  activeKey,
  online,
  canManageUsers,
  onSelect,
  onBack,
  onNewScene,
  onLogout,
}: {
  activeKey: SettingsKey;
  online: boolean;
  canManageUsers?: boolean;
  onSelect: (key: SettingsKey) => void;
  onBack: () => void;
  onNewScene?: (onCreated?: (id: string) => void) => void;
  onLogout: () => void;
}) {
  const { state, spaces, connections } = useApp();
  const [query, setQuery] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => { setDrawerOpen(false); }, [activeKey]);

  const extraTabs = extensionSettingsTabs(state);
  const showUsers = Boolean(canManageUsers || isTeam());
  const owner = state.actor?.role === 'owner' && state.actor.adminView;

  const locale = getLocale();
  const groups = useMemo<SettingsNavGroup[]>(() => {
    const generalItems: SettingsNavItem[] = [
      { key: 'appearance', label: tr('appearance'), icon: Palette, keywords: tr('appearanceKeywords') },
      { key: 'account', label: tr('account'), icon: ShieldCheck, keywords: tr('accountKeywords') },
    ];
    if (showUsers) {
      generalItems.push({ key: 'users', label: tr('teamMembers'), icon: UsersIcon, keywords: tr('teamKeywords') });
    }
    const base: SettingsNavGroup[] = [
      { id: 'general', label: tr('general'), items: generalItems },
      {
        id: 'system',
        label: tr('agentSystem'),
        items: [
          { key: 'spaces', label: tr('spacesNav'), icon: Layers, keywords: tr('spacesKeywords') },
          { key: 'models', label: tr('harnessModels'), icon: Cpu, keywords: tr('harnessKeywords') },
          { key: 'secrets', label: tr('secrets'), icon: KeyRound, keywords: tr('credentialKeywords') },
          { key: 'mcp', label: tr('mcp'), icon: Plug, keywords: tr('mcpKeywords') },
          { key: 'skills', label: tr('skills'), icon: Puzzle, keywords: tr('skillKeywords') },
          { key: 'backup', label: tr('backupService'), icon: HardDriveDownload, keywords: tr('backupKeywords') },
        ],
      },
      {
        id: 'runtime',
        label: tr('monitoring'),
        items: [
          { key: 'overview', label: tr('overview'), icon: LayoutDashboard, keywords: tr('overviewKeywords') },
          { key: 'tasks', label: tr('queue'), icon: ListChecks, keywords: tr('taskKeywords') },
          { key: 'collab', label: tr('collab'), icon: MessagesSquare, keywords: tr('collabKeywords') },
          { key: 'usage', label: tr('usage'), icon: BarChart3, keywords: tr('usageKeywords') },
          { key: 'events', label: tr('events'), icon: ScrollText, keywords: tr('eventKeywords') },
        ],
      },
    ];
    if (extraTabs.length > 0) {
      base.push({
        id: 'extensions',
        label: tr('extensions'),
        items: extraTabs.map(t => ({
          key: t.id,
          label: t.label,
          icon: Puzzle,
          keywords: `${t.label} ${t.id} ${tr('extensionKeywords')}`,
        })),
      });
    }
    if (!owner) {
      for (const group of base) group.items = group.items.filter(item => item.key !== 'secrets' && item.key !== 'mcp');
    }
    return base;
  }, [extraTabs, showUsers, owner, locale]);

  const decisions = taskAttention(state).count;
  const spaceProblems = countSpaceProblems(spaces, s => sceneHealth(s, connections));
  const runningTasks = state.tasks.filter(t => t.status === 'running').length;
  const collabPending = state.collab?.pending || 0;
  const skillsCount = (state.skills || []).length;
  const mcpCount = state.mcpCount || 0;

  const metaCount: Record<string, { value: number; warn?: boolean; subtle?: boolean }> = {
    ...(spaceProblems > 0 ? { spaces: { value: spaceProblems, warn: true } } : {}),
    ...(decisions > 0 ? { overview: { value: decisions, warn: true } } : {}),
    ...(runningTasks > 0 ? { tasks: { value: runningTasks } } : {}),
    ...(collabPending > 0 ? { collab: { value: collabPending } } : {}),
    ...(mcpCount > 0 ? { mcp: { value: mcpCount, subtle: true } } : {}),
    ...(skillsCount > 0 ? { skills: { value: skillsCount, subtle: true } } : {}),
  };

  const q = query.trim().toLowerCase();
  const filteredGroups = useMemo(() => {
    if (!q) return groups;
    return groups
      .map(g => ({
        ...g,
        items: g.items.filter(item =>
          item.label.toLowerCase().includes(q)
          || item.keywords.toLowerCase().includes(q)
          || g.label.toLowerCase().includes(q),
        ),
      }))
      .filter(g => g.items.length > 0);
  }, [groups, q]);

  const currentMeta = useMemo(() => {
    for (const g of groups) {
      const found = g.items.find(i => i.key === activeKey);
      if (found) return { group: g.label, item: found };
    }
    return { group: tr('general'), item: groups[0].items[0] };
  }, [groups, activeKey]);

  const renderContent = () => {
    const extTab = extraTabs.find(t => t.id === activeKey);
    if (extTab) return <extTab.component />;
    switch (activeKey) {
      case 'appearance': return <AppearanceView />;
      case 'account': return <AccountView />;
      case 'users': return <Users spaces={spaces} />;
      case 'spaces': return <SpacesSettingsView onNewScene={onNewScene} />;
      case 'overview': return <Overview />;
      case 'tasks': return <Tasks />;
      case 'collab': return <Collab />;
      case 'usage': return <Usage />;
      default:
        return <System section={SYSTEM_SECTIONS.has(activeKey) ? (activeKey as SystemSection) : 'backup'} embedded />;
    }
  };

  return (
    <div className="st-shell">
      {drawerOpen && <div className="st-scrim" onClick={() => setDrawerOpen(false)} />}

      <aside className={drawerOpen ? 'st-nav open' : 'st-nav'} aria-label={tr('settingsNav')}>
        <div className="st-nav-top">
          <button type="button" className="st-back-btn" onClick={onBack}>
            <ArrowLeft size={15} />
            <span>{tr('backToChat')}</span>
          </button>
          <label className="st-search">
            <Search size={14} />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={tr('settingsPlaceholder')}
              aria-label={tr('searchSettings')}
            />
            {query && (
              <button
                type="button"
                className="st-search-clear"
                aria-label={tr('clearSearch')}
                onClick={() => setQuery('')}
              >
                <X size={13} />
              </button>
            )}
          </label>
        </div>

        <nav className="st-nav-scroll">
          {filteredGroups.map(group => (
            <div key={group.id} className="st-group">
              <div className="st-group-label">{group.label}</div>
              {group.items.map(item => {
                const Icon = item.icon;
                const active = activeKey === item.key;
                const badge = metaCount[item.key];
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={active ? 'st-item active' : 'st-item'}
                    onClick={() => onSelect(item.key)}
                  >
                    <Icon size={15} strokeWidth={active ? 2.1 : 1.75} />
                    <span className="st-item-label">{item.label}</span>
                    {badge && (
                      <b className={badge.subtle ? 'st-count subtle' : badge.warn ? 'st-count warn' : 'st-count'}>
                        {badge.value}
                      </b>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
          {filteredGroups.length === 0 && <div className="st-empty-search">{tr('noMatches')}</div>}
        </nav>

        <div className="st-nav-foot">
          <div className="st-account">
            <AgentAvatar size={28} name={brand.agent} online={online} />
            <div className="st-account-meta">
              <strong>{brand.agent}</strong>
              <small>{online ? tr('online') : tr('offline')}</small>
            </div>
          </div>
          <button type="button" className="st-logout-btn" onClick={onLogout} title={tr('signOut')}>
            <LogOut size={14} />
            <span>{tr('signOutShort')}</span>
          </button>
        </div>
      </aside>

      <section className="st-main">
        <header className="st-topbar">
          <div className="st-topbar-left">
            <button
              type="button"
              className="st-mobile-toggle"
              onClick={() => setDrawerOpen(v => !v)}
              aria-label={tr('toggleSettings')}
            >
              <PanelLeft size={15} />
              <span>{tr('menu')}</span>
            </button>
            <div className="st-crumb">
              <span className="st-crumb-root">{tr('settings')}</span>
              <ChevronRight size={13} />
              <span className="st-crumb-group">{currentMeta.group}</span>
              <ChevronRight size={13} />
              <strong>{currentMeta.item.label}</strong>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onBack} title={tr('backToChat')} aria-label={tr('backToChat')}>
            <X size={16} />
          </button>
        </header>

        <div className="st-body">
          <div className="st-container">
            {renderContent()}
          </div>
        </div>
      </section>
    </div>
  );
}

export default SettingsShell;
