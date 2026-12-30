// Browser integration. Run with Chrome installed: node --test tests/web-shell.browser.mjs
// A production dashboard bundle, a local identity fixture and an empty team instance. No upstream accounts.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {build} from 'vite';

test('owner enrollment → full-bleed portal → invitation → member navigation on desktop and mobile', async t => {
 const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
 const dir = mkdtempSync(join(tmpdir(), 'herald-web-'));
 let service, browser;
 t.after(async () => {
  await browser?.close();
  if (service && service.exitCode === null && service.signalCode === null) {
   service.kill();
   await once(service, 'exit');
  }
  rmSync(dir, {recursive: true, force: true});
 });
 const ext = join(dir, 'portal');
 mkdirSync(join(ext, 'web'), {recursive: true});
 for (const folder of ['channels', 'harnesses', 'prompts']) symlinkSync(resolve(folder), join(dir, folder), 'dir');
 writeFileSync(join(dir, 'key'), randomBytes(32), {mode: 0o600});
 writeFileSync(join(ext, 'extension.json'), JSON.stringify({name: 'portal', version: '1.0.0', herald: '>=0.2', description: 'Test portal'}));
 writeFileSync(join(ext, 'index.mjs'), `
  import {defineExtension} from '@herald/sdk';
  export default defineExtension({
   stateForActor: actor => ({role: actor.role}),
   publicAvatar: () => Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
   authProviders: [{
    id: 'local', label: 'Local', enabled: () => true, startUrl: '/api/auth/local/start',
    routes(app, ctx) {
     app.get('/start', async (_req, reply) => {
      const subject = ctx.db.prepare('SELECT 1 FROM admin').get() ? 'second' : 'first';
      ctx.prepareIdentityClaim(reply, {subject});
      return reply.redirect('/');
     });
    }
   }]
  });
 `);
 writeFileSync(join(ext, 'web', 'index.tsx'), `
  import {defineWebExtension, useExtensionState} from '@herald/sdk/web';
  export default defineWebExtension({
   slots: {chatAside: ({threadId,spaceId,canWrite,onClose}) =>
    <button id="panel" onClick={() => {onClose();onClose();}}>{threadId} / {spaceId} / {String(canWrite)}</button>},
   navOverrides: {rail: true, defaultPage: 'portal', rename: {portal: 'Portal'}},
   pages: [
    {id: 'portal', label: 'Home', fullBleed: true, component: () =>
     <div id="portal" style={{height:'100%'}}>{useExtensionState('portal').role}</div>},
    {id: 'regular', label: 'Regular', component: () => <p id="regular">Regular</p>}
   ]
  });
 `);
 const original = process.env.HERALD_EXTENSIONS;
 try {
  process.env.HERALD_EXTENSIONS = ext;
  await build({logLevel: 'error', build: {outDir: join(dir, 'dist')}});
 } finally {
  if (original === undefined) delete process.env.HERALD_EXTENSIONS;
  else process.env.HERALD_EXTENSIONS = original;
 }
 service = fork(resolve('core/main.ts'), [], {
  cwd: dir, env: {
   PATH: process.env.PATH, HOME: dir, HERALD_PORT: '0', HERALD_BROKER_HOST: '127.0.0.1', HERALD_BROKER_PORT: '39852',
   HERALD_EXTENSIONS: ext, HERALD_KEY: join(dir, 'key'), HERALD_DATA: join(dir, 'data'),
   HERALD_CONFIG: join(dir, 'profile.json'), HERALD_PROFILE: JSON.stringify({mode: 'team', extensions: [], agent: {name: 'Test'}}),
   HERALD_OWNER_CLAIM_PROVIDERS: 'local', HERALD_TEAM_INVITE_PROVIDERS: 'local',
  },
 });
 const [{dashboardURL}] = await Promise.race([
  once(service, 'message', {signal: AbortSignal.timeout(15000)}),
  once(service, 'exit').then(([code]) => { throw Error('Dashboard exited at startup: ' + code); }),
 ]);
 browser = await chromium.launch({channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome'});
 const page = await browser.newPage({viewport: {width: 1280, height: 800}});
 page.setDefaultTimeout(6000);
 await page.route('**/*', route => route.request().url().startsWith(dashboardURL + '/') ? route.continue() : route.abort());
 const click = name => page.getByRole('button', {name, exact: true}).click();
 await page.goto(dashboardURL);
 await page.waitForFunction(() => document.querySelector('.login img')?.naturalWidth === 1);
 assert.equal((await page.request.get(dashboardURL + '/api/state')).status(), 401);
 await click('Local');
 await click('取消并返回');
 await click('Local');
 await page.locator('input[name=token]').fill(readFileSync(join(dir, 'data/control/setup-token'), 'utf8').trim());
 await click('确认认领');
 await page.waitForSelector('#portal');
 assert.equal(await page.locator('#portal').textContent(), 'owner');
 await page.waitForFunction(() => document.querySelector('.sidebar img')?.naturalWidth === 1);
 assert.deepEqual(await page.locator('#portal').boundingBox(), {x: 70, y: 0, width: 1210, height: 800});
 await click('展开侧栏');
 assert.ok((await page.locator('#portal').boundingBox()).x > 200);
 await click('收起侧栏');
 assert.equal(await page.getByRole('button', {name: 'Portal'}).getAttribute('aria-current'), 'page');
 await click('Regular');
 await page.waitForSelector('#regular');
 assert.ok((await page.locator('#regular').boundingBox()).y > 0);
 await page.goto(dashboardURL+'/#/chat');
 const panel = page.locator('#panel');
 const toggle = page.locator('.chat-header button[aria-expanded]');
 await panel.filter({hasText:'main / private / true'}).waitFor();
 await panel.click();
 await page.getByRole('button',{name:'展开对话面板'}).waitFor();
 assert.equal(await panel.count(),0);
 assert.ok(await toggle.evaluate(el=>el===document.activeElement));
 await page.setViewportSize({width:390,height:844});
 await click('展开对话面板');
 const drawer = page.getByRole('dialog',{name:'对话面板'});
 await drawer.waitFor();
 await page.keyboard.press('Escape');
 await drawer.waitFor({state:'detached'});
 assert.ok(await toggle.evaluate(el=>el===document.activeElement));
 await page.setViewportSize({width:1280,height:800});
 await page.goto(dashboardURL+'/#/regular');
 await page.waitForSelector('#regular');
 await click('成员管理');
 await click('邀请外部账号');
 await page.locator('input[name=displayName]').fill('Second');
 await page.locator('select[name=space-shared]').selectOption('viewer');
 await click('生成邀请码');
 const invitation = await page.locator('input[readonly]').inputValue();
 await click('完成');
 await click('退出登录');
 await click('Local · 可接受邀请');
 await page.locator('input[name=token]').fill(invitation);
 await click('接受邀请');
 await page.waitForSelector('#portal');
 assert.equal(await page.locator('#portal').textContent(), 'member');
 assert.equal(await page.getByRole('button', {name: '成员管理'}).count(), 0);
 assert.equal(await page.getByRole('navigation', {name: '工作空间'}).getByRole('button').count(), 1);
 await page.setViewportSize({width: 390, height: 844});
 const mobile = await page.locator('#portal').boundingBox();
 assert.equal(mobile.width, 390);
 assert.equal(mobile.height + mobile.y, 844);
 await click('菜单');
 await page.getByRole('navigation', {name: '工作空间'}).waitFor();
 assert.ok((await page.locator('.sidebar').boundingBox()).width > 200);
 await click('共同知识');
 await page.waitForURL('**/#/scene/shared');
});
