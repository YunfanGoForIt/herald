import assert from 'node:assert/strict';
import test from 'node:test';
import { memo } from 'react';
import { MessageSquare } from 'lucide-react';
import { SDK_FEATURES, supportsSdk } from '../core/version.ts';
import {
  findActiveSidebarItemKey,
  isIconComponent,
  isSidebarItemActive,
  normalizeSidebarGlyph,
  normalizeSidebarPath,
  resolveExtensionSidebarSections,
} from '../web/lib/sidebar-sections.ts';

test('SDK_FEATURES advertises web.sidebar-sections', () => {
  assert.ok(SDK_FEATURES.includes('web.sidebar-sections'));
  assert.equal(supportsSdk('web.sidebar-sections'), true);
});

test('isIconComponent accepts function, Lucide forwardRef, and React.memo components', () => {
  const FnIcon = () => null;
  const MemoIcon = memo(() => null);
  assert.equal(isIconComponent(FnIcon), true);
  assert.equal(isIconComponent(MessageSquare), true);
  assert.equal(isIconComponent(MemoIcon), true);
  assert.equal(isIconComponent('📚'), false);
  assert.equal(isIconComponent({}), false);
  assert.equal(isIconComponent(null), false);
});

test('normalizeSidebarGlyph preserves compound ZWJ/flag emojis as a single grapheme cluster', () => {
  assert.equal(normalizeSidebarGlyph('📚'), '📚');
  assert.equal(normalizeSidebarGlyph('👨‍👩‍👧‍👦 extra'), '👨‍👩‍👧‍👦');
  assert.equal(normalizeSidebarGlyph('🇺🇸'), '🇺🇸');
  assert.equal(normalizeSidebarGlyph('  '), undefined);
  assert.equal(normalizeSidebarGlyph('a\nb'), undefined);
});

test('normalizeSidebarPath cleans hash/leading slashes and rejects traversal, fragments, and unsafe schemes', () => {
  assert.equal(normalizeSidebarPath('miniapps/todo'), 'miniapps/todo');
  assert.equal(normalizeSidebarPath('#/miniapps/todo'), 'miniapps/todo');
  assert.equal(normalizeSidebarPath('/feed?tab=1'), 'feed?tab=1');
  for (const bad of [
    '',
    '   ',
    '?tab=1',
    'javascript:alert(1)',
    '#   javascript:alert(1)',
    '##javascript:alert(1)',
    'javascript%3Aalert(1)',
    'https://evil.example/x',
    '//evil.example/x',
    '\\evil.example',
    'miniapps/../settings',
    'miniapps/%2e%2e/settings',
    'miniapps/todo#frag',
    'miniapps/',
    'miniapps//a',
    'miniapps/bad\npath',
    'feed?a=1?b=2',
  ]) {
    assert.equal(normalizeSidebarPath(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('isSidebarItemActive and findActiveSidebarItemKey handle sub-ids, query matching, and unique active selection', () => {
  assert.equal(isSidebarItemActive('feed', 'feed', undefined), true);
  assert.equal(isSidebarItemActive('feed', 'feed', 'sub'), false);
  assert.equal(isSidebarItemActive('miniapps/todo', 'miniapps', 'todo'), true);
  assert.equal(isSidebarItemActive('miniapps/reading%20list', 'miniapps', 'reading list'), true);
  assert.equal(isSidebarItemActive('tasks?filter=active', 'tasks', undefined, ''), false);
  assert.equal(isSidebarItemActive('tasks?filter=active', 'tasks', undefined, 'filter=complete'), false);
  assert.equal(isSidebarItemActive('tasks?filter=active&space=p', 'tasks', undefined, 'space=p&filter=active'), true);
  assert.equal(isSidebarItemActive('miniapps/other', 'miniapps', 'todo'), false);

  const sections = resolveExtensionSidebarSections([
    () => [
      { id: 's1', label: 'One', items: [{ id: 'i1', label: 'First', path: 'miniapps/todo' }] },
      { id: 's2', label: 'Two', items: [{ id: 'i2', label: 'Duplicate Path', path: 'miniapps/todo' }] },
    ],
  ], {});
  assert.equal(findActiveSidebarItemKey(sections, 'miniapps', 'todo', ''), 's1\0i1');
  assert.equal(findActiveSidebarItemKey(sections, 'chat', undefined, ''), null);
});

test('resolveExtensionSidebarSections preserves Lucide/memo icons, ZWJ glyphs, error isolation, dedupe and order', () => {
  const MemoIcon = memo(() => null);
  const sections = resolveExtensionSidebarSections([
    () => { throw new Error('broken provider'); },
    () => [
      {
        id: 'late',
        label: 'Late',
        order: 50,
        items: [
          { id: 'a', label: 'Lucide Item', path: '#/miniapps/a', icon: MessageSquare, badge: 3.8 },
          { id: 'b', label: 'Memo Item', path: 'miniapps/b', icon: MemoIcon, badge: 0.4 },
          { id: 'a', label: 'Duplicate A', path: 'miniapps/dup' },
          { id: 'bad', label: 'Bad URL', path: 'https://example.com' },
        ],
      },
      {
        id: 'empty',
        label: 'Empty After Filter',
        items: [{ id: 'x', label: 'Invalid', path: 'javascript:void(0)' }],
      },
    ],
    () => [
      {
        id: 'early',
        label: 'Pinned Apps',
        order: 10,
        items: [
          { id: 'family', label: 'Family Board', path: 'miniapps/family', icon: '👨‍👩‍👧‍👦', badge: 0 },
        ],
      },
      {
        id: 'late',
        label: 'Duplicate Section',
        order: 1,
        items: [{ id: 'z', label: 'Ignored', path: 'miniapps/z' }],
      },
      {
        id: 'default-order',
        label: 'Default Order',
        order: Number.NaN,
        items: [{ id: 'd', label: 'Doc', path: 'knowledge' }],
      },
    ],
  ], {});

  assert.deepEqual(sections.map(s => s.id), ['early', 'late', 'default-order']);
  assert.equal(sections[0].items[0].icon, '👨‍👩‍👧‍👦');
  assert.equal(sections[0].items[0].badge, undefined);
  assert.equal(sections[1].items.length, 2);
  assert.equal(sections[1].items[0].icon, MessageSquare);
  assert.equal(sections[1].items[0].badge, 3);
  assert.equal(sections[1].items[1].icon, MemoIcon);
  assert.equal(sections[1].items[1].badge, undefined);
  assert.equal(sections[2].order, 100);
});
