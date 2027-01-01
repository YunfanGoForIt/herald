import assert from 'node:assert/strict';
import test from 'node:test';
import { SDK_FEATURES, supportsSdk } from '../core/version.ts';
import {
  filterSidebarPrimaryPages,
  shouldShowSidebarSettings,
  shouldShowSidebarSpaces,
} from '../web/lib/nav-overrides.ts';

test('SDK_FEATURES advertises web.hide-spaces', () => {
  assert.ok(SDK_FEATURES.includes('web.hide-spaces'));
  assert.equal(supportsSdk('web.hide-spaces'), true);
});

test('shouldShowSidebarSpaces hides built-in spaces section only when spaces is in hide set', () => {
  assert.equal(shouldShowSidebarSpaces(new Set()), true);
  assert.equal(shouldShowSidebarSpaces(new Set(['overview', 'tasks'])), true);
  assert.equal(shouldShowSidebarSpaces(new Set(['spaces'])), false);
  assert.equal(shouldShowSidebarSpaces(new Set(['overview', 'spaces'])), false);
});

test('filterSidebarPrimaryPages keeps extension pages with id "spaces" visible when hiding built-in spaces', () => {
  const core = [{ id: 'chat' }, { id: 'overview' }, { id: 'tasks' }, { id: 'knowledge' }];
  const ext = [{ id: 'spaces' }, { id: 'feed' }, { id: 'hidden-ext' }];
  const hide = new Set(['overview', 'spaces', 'hidden-ext']);

  const shown = filterSidebarPrimaryPages(core, ext, hide);
  assert.deepEqual(shown.map(p => p.id), ['chat', 'tasks', 'knowledge', 'spaces', 'feed']);
});

test('shouldShowSidebarSettings respects admin visibility and settings/system hide entries', () => {
  assert.equal(shouldShowSidebarSettings(true, new Set()), true);
  assert.equal(shouldShowSidebarSettings(true, new Set(['spaces'])), true);
  assert.equal(shouldShowSidebarSettings(false, new Set()), false);
  assert.equal(shouldShowSidebarSettings(undefined, new Set()), false);
  assert.equal(shouldShowSidebarSettings(true, new Set(['settings'])), false);
  assert.equal(shouldShowSidebarSettings(true, new Set(['system'])), false);
});
