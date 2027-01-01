// Pure helpers for evaluating extension navOverrides.hide entries in the sidebar.

export const SIDEBAR_SPACES_KEY = 'spaces';

/** Whether the sidebar's built-in workspaces ("spaces") section should be shown. */
export function shouldShowSidebarSpaces(hide: ReadonlySet<string>): boolean {
  return !hide.has(SIDEBAR_SPACES_KEY);
}

/** Whether the bottom Settings button should be shown in the sidebar. */
export function shouldShowSidebarSettings(hasAdmin: boolean | undefined, hide: ReadonlySet<string>): boolean {
  return Boolean(hasAdmin) && !hide.has('settings') && !hide.has('system');
}

/**
 * Filters core and extension primary sidebar pages against `navOverrides.hide`.
 * The built-in `'spaces'` section key hides only the built-in workspaces section,
 * never an extension's own top-level page with `id: 'spaces'`.
 */
export function filterSidebarPrimaryPages<C extends { id: string }, E extends { id: string }>(
  corePages: readonly C[],
  extPages: readonly E[],
  hide: ReadonlySet<string>,
): Array<C | E> {
  return [
    ...corePages.filter(p => !hide.has(p.id)),
    ...extPages.filter(p => p.id === SIDEBAR_SPACES_KEY || !hide.has(p.id)),
  ];
}
