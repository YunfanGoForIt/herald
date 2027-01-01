import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countSpaceProblems,
  isGuestSpace,
  shouldHideSidebarSpaces,
} from '../web/lib/spaces-nav.ts';
import { supportsSdk } from '../core/version.ts';

test('shouldHideSidebarSpaces hides sidebar spaces only when Settings is available', () => {
  assert.equal(shouldHideSidebarSpaces(true, true), true);
  // Non-admin team members (showSettings = false) must keep sidebar spaces
  assert.equal(shouldHideSidebarSpaces(true, false), false);
  assert.equal(shouldHideSidebarSpaces(false, true), false);
  assert.equal(shouldHideSidebarSpaces(undefined, true), false);
});

test('isGuestSpace identifies guest spaces cleanly without affecting company/private/shared', () => {
  assert.equal(isGuestSpace({ id: 'guest', kind: 'company' }), true);
  assert.equal(isGuestSpace({ id: 'cli', kind: 'guest' }), true);
  assert.equal(isGuestSpace({ id: 'private', kind: 'private' }), false);
  assert.equal(isGuestSpace({ id: 'shared', kind: 'shared' }), false);
  assert.equal(isGuestSpace({ id: 'acme', kind: 'company' }), false);
});

test('countSpaceProblems counts spaces with bad or warn connector health only', () => {
  const spaces = [
    { id: 'private', connectors: [] },
    { id: 'healthy', connectors: ['feishu'] },
    { id: 'broken', connectors: ['feishu'] },
    { id: 'unconfigured', connectors: ['feishu'] },
  ];
  const tones = { healthy: 'ok', broken: 'bad', unconfigured: 'warn' };
  assert.equal(countSpaceProblems(spaces, s => tones[s.id] || 'muted'), 2);
  assert.equal(supportsSdk('web.hide-spaces'), true);
});
