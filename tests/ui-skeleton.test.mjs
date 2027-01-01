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

  // style passthrough supports layout properties while preserving explicit props.
  const styled = renderToStaticMarkup(createElement(Skeleton, {
    width: 120,
    height: 16,
    radius: 8,
    style: { marginTop: 8, alignSelf: 'center', maxWidth: 240, flex: '0 1 auto', width: 40, height: 4, borderRadius: 2 },
  }));
  assert.match(styled, /margin-top:8px/);
  assert.match(styled, /align-self:center/);
  assert.match(styled, /max-width:240px/);
  assert.match(styled, /flex:0 1 auto/);
  assert.match(styled, /width:120px/);
  assert.match(styled, /height:16px/);
  assert.match(styled, /border-radius:8px/);

  // style width/height apply when explicit dimension props are omitted.
  const styleOnlyDims = renderToStaticMarkup(createElement(Skeleton, {
    style: { width: '60%', height: 20, marginTop: 4 },
  }));
  assert.match(styleOnlyDims, /width:60%/);
  assert.match(styleOnlyDims, /height:20px/);
  assert.match(styleOnlyDims, /margin-top:4px/);
});

test('work locale catalog defines loading and loadingMessages in both en and zh-CN', () => {
  assert.equal(workCatalog.loading[0].length > 0, true);
  assert.equal(workCatalog.loading[1].length > 0, true);
  assert.equal(workCatalog.loadingMessages[0].length > 0, true);
  assert.equal(workCatalog.loadingMessages[1].length > 0, true);
});

test('components.css and chat.css layer skeleton styles with single-cycle shimmer and reduced-motion fallback', () => {
  const styleEntry = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  const componentsPos = styleEntry.indexOf("./styles/components.css");
  const chatPos = styleEntry.indexOf("./styles/chat.css");
  assert.ok(componentsPos >= 0 && chatPos > componentsPos, 'style.css should import components.css before chat.css');

  const componentsCss = readFileSync(join(root, 'web', 'styles', 'components.css'), 'utf8');
  assert.match(componentsCss, /@keyframes\s+skeletonShimmer\s*\{\s*0%\s*\{\s*background-position:\s*100%\s+0;\s*\}\s*100%\s*\{\s*background-position:\s*-100%\s+0;\s*\}\s*\}/);
  assert.ok(componentsCss.includes('color-mix(in srgb, var(--surface-2) 86%, var(--text))'));
  assert.match(componentsCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.skeleton\s*\{[\s\S]*?animation:\s*none/);
  assert.equal(componentsCss.includes('.skeleton-chat'), false);

  const chatCss = readFileSync(join(root, 'web', 'styles', 'chat.css'), 'utf8');
  assert.ok(chatCss.includes('.skeleton-chat'));
  assert.ok(chatCss.includes('.skeleton-chat-bubble.is-user .skeleton'));
  assert.match(chatCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.skeleton-chat-bubble\.is-user\s+\.skeleton/);
});
