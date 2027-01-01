// Dashboard components of extensions (extensions/<name>/web/index.tsx and external dirs via HERALD_EXTENSIONS /
// HERALD_PLUGIN_DIRS), collected at build time through virtual:herald-plugins.
// Only extensions the server reports as loaded (state.extensions) are shown, so a built-in but disabled extension stays hidden.

import {setExtensionLocaleLookup,type LocalePack} from './i18n';
import type { ComponentType } from 'react';
import { extensions as all, harnesses as harnessWeb, channels as channelWeb } from 'virtual:herald-plugins';
import { resolveExtensionSettingsTabs, type SettingsNavGroupId } from './lib/settings-tabs';
import { collectHarnessConnectorIds, filterLoadedHarnesses } from './lib/harness-connectors';
import {
  resolveExtensionSidebarSections,
  type ExtensionSidebarItem,
  type ExtensionSidebarSection,
  type ExtensionSidebarSectionProvider,
} from './lib/sidebar-sections';
import type { AppState, ConnectorId } from './types';

export type {
  SettingsNavGroupId,
  ExtensionSidebarItem,
  ExtensionSidebarSection,
  ExtensionSidebarSectionProvider,
};

export interface ExtensionPage {
  id: string;
  label: string;
  icon?: ComponentType<{ size?: number }>;
  component: ComponentType<{ id?: string }>;
  /** Fill the available dashboard area without page padding. The page owns scrolling. */
  fullBleed?: boolean;
  /** Hidden from the sidebar navigation (still reachable via #/<id>). */
  hidden?: boolean;
  visible?: (state: AppState) => boolean;
  /** Optional sort order in the sidebar (lower comes first). */
  order?: number;
}

export interface ExtensionSettingsTab {
  id: string;
  label: string;
  icon?: ComponentType<{ size?: number }>;
  /** Target settings navigation group (defaults to 'extensions'). */
  group?: SettingsNavGroupId;
  /** Optional sort order among extension tabs within the target group, placed after built-in items (lower comes first; defaults to 100). */
  order?: number;
  /** Additional search keywords indexed by the Settings search box. */
  keywords?: string;
  /** Synchronous presentation filter for UI display only. Server routes must still authorize the caller independently. */
  visible?: (state: AppState) => boolean;
  component: ComponentType;
}

export interface ExtensionOnboardingStep {
  id: string;
  title: string;
  description?: string;
  done?: (state: AppState) => boolean;
  actionLabel?: string;
  actionPath?: string;
}

export interface ExtensionNavOverrides {
  hide?: string[];
  rename?: Record<string, string>;
  defaultPage?: string;
  /** Enable the desktop sidebar toggle. True starts with an icon rail, false starts expanded. */
  rail?: boolean;
}

export interface ExtensionAuthWeb {
  loginExtras?: ComponentType;
  loginPage?: ComponentType<{ initialized: boolean; feishu?: boolean; onDone: () => void }>;
  accountCards?: ComponentType[];
}

export interface ExtensionTheme {
  cssVars?: Record<string, string>;
  logo?: ComponentType<{ size?: number }>;
  tagline?: string;
}

export type ChatAsideContext = Readonly<{
  threadId: string;
  spaceId: string;
  canWrite: boolean;
  shared: boolean;
}>;
export type ChatAsideProps = ChatAsideContext & { onClose: () => void };

export interface SlotProps {
  overview: {};
  sceneHeader: { spaceId: string };
  channelSetup: { spaceId: string; channel: string };
  sceneBody: { spaceId: string };
  topbarRight: {};
  sidebarFooter: {};
  chatAside: ChatAsideProps;
}
export type SlotDescriptor<K extends keyof SlotProps> = {
  component: ComponentType<SlotProps[K]>;
  /** Synchronous presentation filter. Server routes must still authorize the caller. */
  visible?: (state: AppState, context: Readonly<Omit<SlotProps[K], 'onClose'>>) => boolean;
  /** Positive counts from visible panels are added together when collapsed. */
  badge?: K extends 'chatAside' ? (state: AppState, context: ChatAsideContext) => number : never;
};
export type ExtensionSlots = {
  [K in keyof SlotProps]?: SlotDescriptor<K>['component'] | SlotDescriptor<K>;
};

/** What an extension's web/index.tsx exports. Connector components get the scene id; ids match the server's `connectors`. */
export interface ExtensionWeb {
  locales?: LocalePack;
  connectors?: Record<string, ComponentType<{ space: string }>>;
  /** Rendered at the end of the 用量 page. */
  usage?: ComponentType;
  /** Rendered on the 系统 page, next to the service facts. */
  system?: ComponentType;
  /** Rendered in a task's detail, after its timeline (e.g. files the extension keeps for that task). */
  task?: ComponentType<{ taskId: string }>;
  /** Custom top-level pages mounted at #/<page.id> and optionally listed in the sidebar. */
  pages?: ExtensionPage[];
  /** Hide/rename core navigation entries or override the default landing page. */
  navOverrides?: ExtensionNavOverrides;
  /** Extra tabs rendered in Settings (slotted into their target group or 'extensions'). */
  settingsTabs?: ExtensionSettingsTab[];
  /** Extra widgets rendered in the sidebar below navigation. */
  sidebarWidgets?: ComponentType[];
  /** Rail-compatible navigation sections rendered in the sidebar scroll area. */
  sidebarSections?: ExtensionSidebarSectionProvider;
  /** Onboarding steps rendered on 总览 while incomplete. */
  onboardingSteps?: ExtensionOnboardingStep[];
  /** Auth UI extensions (login extras, custom login page, account cards). */
  auth?: ExtensionAuthWeb;
  /** Runtime theme overrides (CSS custom properties, logo, tagline). */
  theme?: ExtensionTheme;
  /** Named UI injection slots across core views. */
  slots?: ExtensionSlots;
}

setExtensionLocaleLookup(name=>all.find(([id])=>id===name)?.[1].locales);

/** Web parts of the extensions the server has loaded. */
export function loadedExtensions(state: AppState): [string, ExtensionWeb][] {
  const names = state.extensions || {};
  return all.filter(([name]) => Object.hasOwn(names, name));
}

/** Web parts of the harnesses the server has loaded (falls back to all bundled harnesses when state.harnesses is absent). */
export function loadedHarnesses(state?: Pick<AppState, 'harnesses'>): [string, ExtensionWeb][] {
  return filterLoadedHarnesses(harnessWeb, state?.harnesses);
}

export function extensionConnector(state: AppState, connector: ConnectorId) {
  for (const [, web] of loadedExtensions(state)) if (web.connectors?.[connector]) return web.connectors[connector];
  for (const [, web] of loadedHarnesses(state)) if (web.connectors?.[connector]) return web.connectors[connector];
  for (const [, web] of channelWeb) if (web.connectors?.[connector]) return web.connectors[connector];
  return null;
}

/** Connector IDs whose dashboard cards are supplied by loaded harness web modules (excluding channels). */
export function harnessConnectorIds(state?: Pick<AppState, 'harnesses'>): Set<string> {
  return collectHarnessConnectorIds(loadedHarnesses(state));
}

export function harnessConnectorComponent(state: Pick<AppState, 'harnesses'> | undefined, connector: ConnectorId) {
  for (const [, web] of loadedHarnesses(state)) if (web.connectors?.[connector]) return web.connectors[connector];
  return null;
}

export function extensionPages(state: AppState): ExtensionPage[] {
  return loadedExtensions(state)
    .flatMap(([, web]) => web.pages || [])
    .filter(page => {
      try { return !page.visible || page.visible(state); }
      catch { return false; }
    })
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

export function extensionNavOverrides(state: AppState) {
  const hide = new Set<string>();
  const rename: Record<string, string> = {};
  let defaultPage: string | undefined;
  let rail: boolean | undefined;
  for (const [, web] of loadedExtensions(state)) {
    const nav = web.navOverrides;
    if (!nav) continue;
    for (const id of nav.hide || []) hide.add(id);
    if (nav.rename) Object.assign(rename, nav.rename);
    if (nav.defaultPage && !defaultPage) defaultPage = nav.defaultPage;
    if (typeof nav.rail === 'boolean') rail ??= nav.rail;
  }
  return { hide, rename, defaultPage, rail };
}

export function extensionSettingsTabs(state: AppState): ExtensionSettingsTab[] {
  return resolveExtensionSettingsTabs(
    loadedExtensions(state).flatMap(([, web]) => web.settingsTabs || []),
    state,
  );
}

export function extensionSidebarWidgets(state: AppState): ComponentType[] {
  return loadedExtensions(state).flatMap(([, web]) => web.sidebarWidgets || []);
}

export function extensionSidebarSections(state: AppState): ExtensionSidebarSection[] {
  const providers = loadedExtensions(state)
    .map(([, web]) => web.sidebarSections)
    .filter((fn): fn is ExtensionSidebarSectionProvider => typeof fn === 'function');
  return resolveExtensionSidebarSections(providers, state);
}

export function extensionOnboardingSteps(state: AppState): ExtensionOnboardingStep[] {
  return loadedExtensions(state).flatMap(([, web]) => web.onboardingSteps || []);
}

export function extensionAuth(state: AppState | null, loginExtensions: string[] = []): {
  loginExtras: ComponentType[];
  loginPage: ExtensionAuthWeb['loginPage'] | null;
  accountCards: ComponentType[];
} {
  const source = state ? loadedExtensions(state) : all.filter(([name]) => loginExtensions.includes(name));
  const loginExtras: ComponentType[] = [];
  const accountCards: ComponentType[] = [];
  let loginPage: ExtensionAuthWeb['loginPage'] | null = null;
  for (const [, web] of source) {
    if (web.auth?.loginExtras) loginExtras.push(web.auth.loginExtras);
    if (web.auth?.loginPage && !loginPage) loginPage = web.auth.loginPage;
    if (web.auth?.accountCards) accountCards.push(...web.auth.accountCards);
  }
  return { loginExtras, loginPage, accountCards };
}

export function extensionTheme(state: AppState): {
  cssVars: Record<string, string>;
  logo: ExtensionTheme['logo'] | null;
  tagline?: string;
} {
  const cssVars: Record<string, string> = {};
  let logo: ExtensionTheme['logo'] | null = null;
  let tagline: string | undefined;
  for (const [, web] of loadedExtensions(state)) {
    const t = web.theme;
    if (!t) continue;
    if (t.cssVars) Object.assign(cssVars, t.cssVars);
    if (t.logo && !logo) logo = t.logo;
    if (t.tagline && !tagline) tagline = t.tagline;
  }
  return { cssVars, logo, tagline };
}

/** Applies loaded extension CSS custom properties onto document.documentElement and returns a cleanup callback. */
export function applyExtensionTheme(state: AppState): () => void {
  const { cssVars } = extensionTheme(state);
  const entries = Object.entries(cssVars);
  if (!entries.length || typeof document === 'undefined') return () => {};
  const rootStyle = document.documentElement.style;
  const prev = entries.map(([k]) => [k, rootStyle.getPropertyValue(k)] as const);
  for (const [k, v] of entries) rootStyle.setProperty(k, v);
  return () => {
    for (const [k, v] of prev) {
      if (v) rootStyle.setProperty(k, v);
      else rootStyle.removeProperty(k);
    }
  };
}
