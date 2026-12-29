import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft, BarChart3, Check, ChevronRight, Cpu, HardDriveDownload, KeyRound,
  LayoutDashboard, ListChecks, LogOut, MessagesSquare, Palette, PanelLeft, Plug, Puzzle,
  ScrollText, Search, ShieldCheck, Users as UsersIcon, X, type LucideIcon,
} from 'lucide-react';
import { applyTheme, brand, getSavedTheme, isTeam, THEMES, type ThemeId } from '../brand';
import { useApp } from '../context';
import { taskAttention } from '../lib/task-view';
import { extensionAuth, extensionSettingsTabs } from '../extensions';
import { AgentAvatar } from '../components/Logo';
import { Card } from '../components/ui';
import { FeishuLoginCard, PreferencesCard } from '../connectors/SettingsConnectors';
import { PageHeader } from './PageHeader';
import { Overview } from './Overview';
import { Tasks } from './Tasks';
import Collab from './Collab';
import { Usage } from './Usage';
import { Users } from './Users';
import System, { type SystemSection } from './System';

export type SettingsKey =
  | 'appearance'
  | 'account'
  | 'users'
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
      <PageHeader title="形象与外观" subtitle="选择界面配色主题与显示偏好，改动即时生效并保存在当前浏览器。" />
      <Card title="智能体形象">
        <div className="user-cell">
          <AgentAvatar size={56} name={brand.agent} online />
          <div>
            <strong style={{ fontSize: 16 }}>{brand.agent}</strong>
            <div className="muted small">
              {brand.owner ? `所有者：${brand.owner}` : '个人/团队智能体控制台'} · 时区 {brand.timeZone}
            </div>
          </div>
        </div>
      </Card>
      <Card title="界面主题" subtitle="提供 6 套精选暖纸与暗色皮肤，不会覆盖已加载扩展的自定义主题变量。">
        <div className="theme-grid" role="radiogroup" aria-label="界面主题">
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
      <PageHeader title="账号与安全" subtitle="管理登录绑定、偏好设置与扩展账号卡片。" />
      <div className="connectors">
        <FeishuLoginCard />
        <PreferencesCard />
        {accountCards.map((AccountCard, i) => <AccountCard key={i} />)}
      </div>
    </>
  );
}

export function SettingsShell({
  activeKey,
  online,
  canManageUsers,
  onSelect,
  onBack,
  onLogout,
}: {
  activeKey: SettingsKey;
  online: boolean;
  canManageUsers?: boolean;
  onSelect: (key: SettingsKey) => void;
  onBack: () => void;
  onLogout: () => void;
}) {
  const { state, spaces } = useApp();
  const [query, setQuery] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => { setDrawerOpen(false); }, [activeKey]);

  const extraTabs = extensionSettingsTabs(state);
  const showUsers = Boolean(canManageUsers || isTeam());
  const owner = state.actor?.role === 'owner' && state.actor.adminView;

  const groups = useMemo<SettingsNavGroup[]>(() => {
    const generalItems: SettingsNavItem[] = [
      { key: 'appearance', label: '形象与外观', icon: Palette, keywords: '主题 色系 皮肤 深色 浅色 暖纸 外观 形象 appearance theme' },
      { key: 'account', label: '账号与安全', icon: ShieldCheck, keywords: '登录 密码 飞书 绑定 时区 偏好 account security login' },
    ];
    if (showUsers) {
      generalItems.push({ key: 'users', label: '团队成员', icon: UsersIcon, keywords: '成员 账号 角色 权限 空间 users team members rbac' });
    }
    const base: SettingsNavGroup[] = [
      { id: 'general', label: '常规', items: generalItems },
      {
        id: 'system',
        label: '智能体与系统',
        items: [
          { key: 'models', label: '执行器与模型', icon: Cpu, keywords: '执行器 模型 优先级 思考强度 claude codex antigravity opencode pi acp harness models' },
          { key: 'secrets', label: '凭据', icon: KeyRound, keywords: '凭据 密钥 token api key secret secrets' },
          { key: 'mcp', label: 'MCP 服务', icon: Plug, keywords: 'mcp 服务 工具 插件 stdio http sse server tools' },
          { key: 'skills', label: '技能', icon: Puzzle, keywords: '技能 插件 扩展 skill skills' },
          { key: 'backup', label: '备份与服务', icon: HardDriveDownload, keywords: '备份 快照 导出 加密 服务 node 版本 时区 backup service' },
        ],
      },
      {
        id: 'runtime',
        label: '运行与监控',
        items: [
          { key: 'overview', label: '总览', icon: LayoutDashboard, keywords: '总览 仪表盘 状态 待处理 告警 overview' },
          { key: 'tasks', label: '任务队列', icon: ListChecks, keywords: '任务 队列 执行 排队 定时 历史 tasks' },
          { key: 'collab', label: '群协作', icon: MessagesSquare, keywords: '群协作 群聊 巡检 呼叫 旁听 collab' },
          { key: 'usage', label: '用量', icon: BarChart3, keywords: '用量 token 费用 缓存 命中率 统计 usage' },
          { key: 'events', label: '运行记录', icon: ScrollText, keywords: '运行记录 日志 事件 报错 events logs' },
        ],
      },
    ];
    if (extraTabs.length > 0) {
      base.push({
        id: 'extensions',
        label: '扩展设置',
        items: extraTabs.map(t => ({
          key: t.id,
          label: t.label,
          icon: Puzzle,
          keywords: `${t.label} ${t.id} 扩展 插件 extension`,
        })),
      });
    }
    if (!owner) {
      for (const group of base) group.items = group.items.filter(item => item.key !== 'secrets' && item.key !== 'mcp');
    }
    return base;
  }, [extraTabs, showUsers, owner]);

  const decisions = taskAttention(state).count;
  const runningTasks = state.tasks.filter(t => t.status === 'running').length;
  const collabPending = state.collab?.pending || 0;
  const skillsCount = (state.skills || []).length;
  const mcpCount = state.mcpCount || 0;

  const metaCount: Record<string, { value: number; warn?: boolean; subtle?: boolean }> = {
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
    return { group: '常规', item: groups[0].items[0] };
  }, [groups, activeKey]);

  const renderContent = () => {
    const extTab = extraTabs.find(t => t.id === activeKey);
    if (extTab) return <extTab.component />;
    switch (activeKey) {
      case 'appearance': return <AppearanceView />;
      case 'account': return <AccountView />;
      case 'users': return <Users spaces={spaces} />;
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

      <aside className={drawerOpen ? 'st-nav open' : 'st-nav'} aria-label="设置导航">
        <div className="st-nav-top">
          <button type="button" className="st-back-btn" onClick={onBack}>
            <ArrowLeft size={15} />
            <span>返回对话</span>
          </button>
          <label className="st-search">
            <Search size={14} />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="搜索设置…"
              aria-label="搜索设置"
            />
            {query && (
              <button
                type="button"
                className="st-search-clear"
                aria-label="清空搜索"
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
          {filteredGroups.length === 0 && <div className="st-empty-search">没有匹配的设置项</div>}
        </nav>

        <div className="st-nav-foot">
          <div className="st-account">
            <AgentAvatar size={28} name={brand.agent} online={online} />
            <div className="st-account-meta">
              <strong>{brand.agent}</strong>
              <small>{online ? '实时连接' : '连接中断'}</small>
            </div>
          </div>
          <button type="button" className="st-logout-btn" onClick={onLogout} title="退出登录">
            <LogOut size={14} />
            <span>退出</span>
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
              aria-label="切换设置目录"
            >
              <PanelLeft size={15} />
              <span>目录</span>
            </button>
            <div className="st-crumb">
              <span className="st-crumb-root">设置</span>
              <ChevronRight size={13} />
              <span className="st-crumb-group">{currentMeta.group}</span>
              <ChevronRight size={13} />
              <strong>{currentMeta.item.label}</strong>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onBack} title="返回对话" aria-label="返回对话">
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
