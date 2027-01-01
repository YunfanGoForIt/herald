import {validateLocalePack} from '../core/i18n/shared.ts';
export {validateLocalePack};
export {getLocale, useLocale, createTranslator, t, translate, extensionText, useExtensionText} from './i18n';
export type {Locale, LocalePack, Catalog, Params} from './i18n';
// The dashboard SDK: the only part of web/ that components' web parts (channels/<id>/web, harnesses/<id>/web,
// extensions/<id>/web) import. Everything here is a stable surface; the rest of web/ is the dashboard's own and may
// change without notice. scripts/check refuses a web part that reaches past it.
//
//   import {ConnectorCard, useApp, type ExtensionWeb} from '../../../web/sdk';

// ---- talking to the server: request(path, method, body) for your own routes; api for the core's
export {api, request, ApiError} from './api';
export type {WeixinLogin} from './api';
// ---- app state (useApp().state is /api/state; state.extensions[<name>] is your extension's state()) and async data
export {useApp} from './context';
export type {AppContextValue} from './context';
export {useAsync} from './hooks';
// ---- building blocks
export {Button, useBusy, Field, Checkbox, SecretField, Badge, Card, Empty, Loading, Skeleton, ErrorNote, Note, Stat, Dialog, secretSaved, Tabs, Facts} from './components/ui';
export type {SkeletonProps} from './components/ui';
export {ConnectorCard, lines} from './connectors/ConnectorCard';
export {RevokeButton} from './connectors/RevokeButton';
export {Section} from './components/Section';
// ---- what a web part exports, and the shapes of the dashboard's data
export type {
  ExtensionWeb,
  ExtensionPage,
  ExtensionSettingsTab,
  SettingsNavGroupId,
  ExtensionSidebarItem,
  ExtensionSidebarSection,
  ExtensionSidebarSectionProvider,
  ExtensionOnboardingStep,
  ExtensionNavOverrides,
  ExtensionAuthWeb,
  ExtensionTheme,
  ExtensionSlots,
  ChatAsideContext,
  ChatAsideProps,
} from './extensions';
export type * from './types';

// ---- added for components (channels, harnesses and extensions import only the SDK)
export {brand} from './brand';
export {formatTime} from './format';

// ---- external workspaces and typed, actor-scoped state
import {useApp as useDashboard} from './context';
import type {ExtensionWeb} from './extensions';
export {isTeam, orgLabel, tagline, THEMES, getSavedTheme, applyTheme} from './brand';
export {canWrite, canCreateTask, hasAdminView} from './context';
export {Markdown} from './components/Markdown';

export function defineWebExtension<T extends ExtensionWeb>(web: T): T {
  if (web.locales) {
    try { validateLocalePack(web.locales); }
    catch (error) {
      console.warn('Invalid extension language pack',error);
      return {...web,locales:undefined};
    }
  }
  return web;
}

export function useExtensionState<T>(name: string): T | undefined {
  const {state} = useDashboard();
  return state.extensions?.[name] ?? undefined;
}
export {AgentAvatar} from './components/Logo';
export {PageHeader} from './pages/PageHeader';
