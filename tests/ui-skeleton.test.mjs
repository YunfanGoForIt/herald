import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SDK_FEATURES, supportsSdk } from '../core/version.ts';
import { Skeleton } from '../web/components/Skeleton.ts';
import workCatalog from '../web/locales/work.ts';

const root = join(import.meta.dirname, '..');

test('SDK_FEATURES advertises web.skeleton and web/sdk.ts exports Skeleton', () => {
  assert.ok(SDK_FEATURES.includes('web.skeleton'));
  assert.equal(supportsSdk('web.skeleton'), true);
  const sdk = readFileSync(join(root, 'web', 'sdk.ts'), 'utf8');
  assert.match(sdk, /\bSkeleton\b/);
});

test('Skeleton renders expected dimensions, circle fallback, radius, className, and aria-hidden', () => {
  const bar = renderToStaticMarkup(createElement(Skeleton, {}));
  assert.match(bar, /aria-hidden="true"/);
  assert.match(bar, /class="skeleton"/);
  assert.match(bar, /width:100%/);
  assert.match(bar, /height:14px/);

  const custom = renderToStaticMarkup(createElement(Skeleton, { width: 120, height: 22, radius: 999, className: 'extra' }));
  assert.match(custom, /class="skeleton extra"/);
  assert.match(custom, /width:120px/);
  assert.match(custom, /height:22px/);
  assert.match(custom, /border-radius:999px/);

  // Circle inherits width when height is omitted, height when width is omitted, and defaults to 32x32.
  const circleW = renderToStaticMarkup(createElement(Skeleton, { width: 40, circle: true }));
  assert.match(circleW, /class="skeleton skeleton-circle"/);
  assert.match(circleW, /width:40px;height:40px/);

  const circleH = renderToStaticMarkup(createElement(Skeleton, { height: 28, circle: true }));
  assert.match(circleH, /width:28px;height:28px/);

  const circleDefault = renderToStaticMarkup(createElement(Skeleton, { circle: true }));
  assert.match(circleDefault, /width:32px;height:32px/);
});

test('work locale catalog defines loading and loadingMessages in both en and zh-CN', () => {
  assert.equal(workCatalog.loading[0].length > 0, true);
  assert.equal(workCatalog.loading[1].length > 0, true);
  assert.equal(workCatalog.loadingMessages[0].length > 0, true);
  assert.equal(workCatalog.loadingMessages[1].length > 0, true);
});

test('components.css defines theme-aware contrast shimmer, user-bubble contrast, and reduced-motion fallback', () => {
  const css = readFileSync(join(root, 'web', 'styles', 'components.css'), 'utf8');
  assert.ok(css.includes('@keyframes skeletonShimmer'));
  assert.ok(css.includes('color-mix(in srgb, var(--surface-2) 86%, var(--text))'));
  assert.ok(css.includes('.skeleton-chat-bubble.is-user .skeleton'));
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.skeleton\s*\{[\s\S]*?animation:\s*none/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.skeleton-chat-bubble\.is-user\s+\.skeleton/);
});
