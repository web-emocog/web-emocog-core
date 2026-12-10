import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createPrecheckSite, PARTICIPANT_PATH, PRECHECK_LINK, SOURCE_ROOT }
  from '../../../local-harness/serve-precheck-site.mjs';

async function siteFor(t, options = {}) {
  const site = await createPrecheckSite(options);
  const origin = await site.listen(0);
  t.after(() => site.close());
  return { ...site, origin };
}

function request(origin, pathname, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: url.port, path: pathname, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('fixture is explicit and off by default; original auth-gated HTML stays unmodified', async t => {
  const site = await siteFor(t);
  assert.equal((await request(site.origin, '/auth/me')).status, 401);
  assert.equal((await request(site.origin, '/__local_preview__/bootstrap.js')).status, 404);
  const html = await request(site.origin, PRECHECK_LINK);
  assert.equal(html.status, 200);
  assert.equal(html.body, await readFile(path.join(SOURCE_ROOT, PARTICIPANT_PATH), 'utf8'));
  assert.doesNotMatch(html.body, /localPreviewNotice|__local_preview__/);
  const app = await request(site.origin, '/apps/participant-web/js/web-page/app-updated.js');
  assert.match(app.body, /\/auth\/me/);
  assert.match(app.body, /role === 'developer' \|\| role === 'admin'/);
  assert.match(app.body, /devModuleEntry = participantInviteBypass && !invitationCode/);
});

test('explicit preview serves canonical site markup and a synthetic read-only identity', async t => {
  const site = await siteFor(t, { preview: true });
  assert.equal(site.server.address().address, '127.0.0.1');
  const me = await request(site.origin, '/auth/me');
  assert.equal(me.status, 200);
  assert.deepEqual(JSON.parse(me.body), { preview: true, user: {
    id: 'local-preview-developer', role: 'developer', name: 'LOCAL PREVIEW (demo)', email: 'preview@example.invalid',
  } });
  assert.equal(me.headers['set-cookie'], undefined);
  for (const route of ['/projects', '/orgs', '/protocols']) {
    const response = await request(site.origin, route);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), []);
  }
  for (const route of ['/', '/apps/web/index.html', '/apps/web/researcher.html', PRECHECK_LINK]) {
    const response = await request(site.origin, route);
    assert.equal(response.status, 200, route);
    assert.match(response.body, /LOCAL PREVIEW \/ DEMO IDENTITY - NOT A REAL BACKEND/);
    assert.match(response.body, /id="localPreviewPrecheckLink"/);
  }
  const html = (await request(site.origin, PRECHECK_LINK)).body;
  const source = await readFile(path.join(SOURCE_ROOT, PARTICIPANT_PATH), 'utf8');
  // Only additive serve-time head/body injection; no rewritten app/model scripts.
  const stripped = html.replace(/\n<script src="\/__local_preview__\/bootstrap.js"><\/script><style>[\s\S]*?<\/style>/, '')
    .replace(/\n      <aside id="localPreviewNotice"[\s\S]*?<\/aside>/, '');
  assert.equal(stripped, source);
  for (const id of ['precheckVideo', 'overlayCanvas', 'LightIndicator', 'VisibilityIndicator', 'startPrecheckBtn']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.ok(html.indexOf('/__local_preview__/bootstrap.js') < html.indexOf('js/precheck-analyzer.js'));
  for (const query of ['', '?developer_module=hub', '?code=demo', '?developer_module=precheck&api=https://example.invalid']) {
    const response = await request(site.origin, PARTICIPANT_PATH + query);
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, PRECHECK_LINK);
  }
});

test('API is a finite read allowlist: every mutation, session and unknown read is denied', async t => {
  const { origin } = await siteFor(t, { preview: true });
  const paths = ['/auth/me', '/auth/login', '/auth/logout', '/auth/me/password', '/projects', '/protocols',
    '/protocols/1/publish', '/sessions', '/sessions/admit', '/ingest', '/invitations/demo/admit',
    '/__local_preview__/bootstrap.js', PRECHECK_LINK, '/api/ingest'];
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    for (const route of paths) {
      const response = await request(origin, route, { method });
      assert.equal(response.status, 405, `${method} ${route}`);
      assert.equal(response.headers.allow, 'GET, HEAD');
    }
  }
  for (const route of ['/sessions', '/sessions/1', '/ingest', '/invitations/demo', '/api/auth/me',
    '/auth/users', '/proxy?url=https://example.invalid', '/uploads/private.json']) {
    assert.equal((await request(origin, route)).status, 404, route);
  }
  assert.equal((await request(origin, '/projects', { headers: { 'X-HTTP-Method-Override': 'POST' } })).status, 400);
  assert.equal((await request(origin, '/auth/me', { headers: { 'Content-Length': '1' }, body: 'x' })).status, 400);
});

test('Host, Origin, fetch metadata, forwarding and absolute proxy targets fail closed', async t => {
  const { origin } = await siteFor(t, { preview: true });
  for (const headers of [
    { Host: 'attacker.invalid' }, { Host: 'localhost:' + new URL(origin).port },
    { Host: '127.0.0.1:8080' }, { Origin: 'https://attacker.invalid' }, { Origin: 'null' },
    { Origin: 'http://127.0.0.1:8080' }, { Forwarded: 'host=127.0.0.1' },
    { 'X-Forwarded-Host': new URL(origin).host }, { 'X-Forwarded-For': '127.0.0.1' },
    { 'X-Real-IP': '127.0.0.1' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
  ]) {
    const response = await request(origin, '/auth/me', { headers });
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.doesNotMatch(response.body, /local-preview-developer/);
  }
  assert.equal((await request(origin, '/auth/me', { headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  for (const route of ['http://example.invalid/auth/me', '//example.invalid/auth/me']) {
    assert.equal((await request(origin, route)).status, 400);
  }
});

test('security headers confine all resources and camera permission to the exact preview page', async t => {
  const { origin } = await siteFor(t, { preview: true });
  const response = await request(origin, PRECHECK_LINK);
  assert.equal(response.headers['permissions-policy'], 'camera=(self), microphone=(), geolocation=()');
  for (const route of ['/apps/web/researcher.html', '/apps/web/developer/emotion-test.html', '/auth/me']) {
    assert.equal((await request(origin, route)).headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
  }
  for (const directive of ["connect-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "form-action 'none'"]) {
    assert.ok(response.headers['content-security-policy'].includes(directive), directive);
  }
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(response.headers['x-frame-options'], 'DENY');
  const head = await request(origin, PRECHECK_LINK, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(head.headers['content-length'], response.headers['content-length']);
});

test('private files, nonmanifest sources and encoded traversal are never served', async t => {
  const { origin } = await siteFor(t, { preview: true });
  for (const route of ['/.env', '/.git/config', '/apps/api/.env', '/apps/api/server.js',
    '/docker/web/public-files.json', '/local-harness/serve-precheck-site.mjs', '/local-harness/serve.mjs',
    '/apps/web/../../apps/api/.env', '/%2e%2e/index.html', '/apps/%2e%2e/index.html',
    '/%252e%252e/index.html', '/apps%2fapi/.env', '/apps%5capi/.env', '/apps\\api/.env',
    '/apps/web/%00index.html', '/apps/web/%', '/apps/web//index.html', '/index.html/']) {
    const response = await request(origin, route);
    assert.ok([400, 404].includes(response.status), route);
    assert.doesNotMatch(response.body, /DATABASE_URL|JWT_SECRET|postgres:/);
  }
  const manifest = JSON.parse(await readFile(path.join(SOURCE_ROOT, 'docker/web/public-files.json'), 'utf8'));
  assert.ok(manifest.files.every(file => !file.startsWith('newlocal-harness/')));
});

test('manifest entries cannot expose dotfiles, directory symlinks or inside/outside file symlinks', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'precheck-site-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'root');
  await mkdir(path.join(root, 'docker/web'), { recursive: true });
  await writeFile(path.join(root, 'index.html'), '<html><head></head><body>Fixture</body></html>');
  await writeFile(path.join(root, '.env'), 'SYNTHETIC-PRIVATE');
  await writeFile(path.join(temp, 'secret.json'), 'SYNTHETIC-PRIVATE');
  await symlink(path.join(temp, 'secret.json'), path.join(root, 'outside.json'));
  await symlink(path.join(root, 'index.html'), path.join(root, 'inside.html'));
  await symlink(temp, path.join(root, 'escape'));
  await writeFile(path.join(root, 'docker/web/public-files.json'), JSON.stringify({
    files: ['index.html', '.env', 'outside.json', 'inside.html', 'escape/secret.json'],
  }));
  const { origin } = await siteFor(t, { root, preview: true });
  assert.equal((await request(origin, '/index.html')).status, 200);
  for (const route of ['/.env', '/outside.json', '/inside.html', '/escape/secret.json']) {
    const response = await request(origin, route);
    assert.ok([400, 404].includes(response.status));
    assert.doesNotMatch(response.body, /SYNTHETIC-PRIVATE/);
  }
});

test('public JS, CSS, model and WASM assets retain correct MIME and bytes', async t => {
  const { origin } = await siteFor(t, { preview: true });
  for (const [file, type] of [
    ['/apps/participant-web/js/precheck-analyzer.js', 'text/javascript'],
    ['/apps/participant-web/js/precheck-analyzer/illumination.js', 'text/javascript'],
    ['/apps/participant-web/js/session-runtime/api-base.mjs', 'text/javascript'],
    ['/apps/participant-web/style.css', 'text/css'],
    ['/apps/participant-web/js/vendor/mediapipe/models/face_landmarker.task', 'application/octet-stream'],
    ['/apps/participant-web/js/vendor/mediapipe/wasm/vision_wasm_internal.wasm', 'application/wasm'],
  ]) {
    const response = await request(origin, file + '?cache=canonical', { method: 'HEAD' });
    assert.equal(response.status, 200, file);
    assert.ok(response.headers['content-type'].startsWith(type), file);
    assert.ok(Number(response.headers['content-length']) > 0, file);
  }
});

// Opt-in: existing local Playwright only, HEADLESS, no install/download, no device.
// LOCAL_PRECHECK_BROWSER=1 node --test apps/api/tests/local-precheck-site.test.mjs
test('headless canonical UI: real role gate, explicit Start, no camera or task auto-start', {
  skip: process.env.LOCAL_PRECHECK_BROWSER !== '1', timeout: 60000,
}, async t => {
  const require = createRequire(new URL('../../autotests/package.json', import.meta.url));
  const { chromium } = require('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const preview = await siteFor(t, { preview: true });
  const closed = await siteFor(t);
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 720 } });
  t.after(() => context.close());
  const network = [], writes = [], errors = [], httpErrors = [];
  const allowedOrigins = new Set([preview.origin, closed.origin]);
  const confineRequest = route => {
    const req = route.request();
    const url = new URL(req.url());
    if (!allowedOrigins.has(url.origin)) { network.push(url.origin); return route.abort(); }
    if (!['GET', 'HEAD'].includes(req.method())) writes.push(req.method() + ' ' + url.pathname);
    return route.continue();
  };
  const denyPhysicalMedia = () => {
    window.__previewMediaCalls = 0;
    window.__previewParticipantReady = false;
    window.addEventListener('wecog:participant-ready', () => { window.__previewParticipantReady = true; });
    // Never call a physical camera, even if a browser previously granted access.
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
      window.__previewMediaCalls++;
      throw new DOMException('Test denies media', 'NotAllowedError');
    } });
  };
  await context.route('**/*', confineRequest);
  await context.addInitScript(denyPhysicalMedia);
  const page = await context.newPage();
  page.on('response', response => {
    if (response.status() >= 400) httpErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(preview.origin + '/apps/web/index.html');
  await page.locator('#localPreviewPrecheckLink').click();
  await page.locator('#step5.active #startPrecheckBtn').waitFor({ state: 'visible', timeout: 10000 })
    .catch(() => { throw new Error(JSON.stringify({ errors, httpErrors, network })); });
  assert.equal(await page.locator('#step1').isVisible(), false);
  const layout = await page.evaluate(() => {
    const notice = document.getElementById('localPreviewNotice').getBoundingClientRect();
    const content = document.querySelector('.container').getBoundingClientRect();
    const hints = document.querySelector('#step5 .precheck-status').getBoundingClientRect();
    return { noticeBottom: notice.bottom, contentTop: content.top,
      contentWidth: content.width, viewportWidth: innerWidth, hintsBottom: hints.bottom, viewportHeight: innerHeight,
      fit: getComputedStyle(document.getElementById('precheckVideo')).objectFit };
  });
  assert.ok(layout.noticeBottom <= layout.contentTop + 1, 'preview notice must not squeeze the app into a side column');
  assert.ok(layout.contentWidth >= Math.min(680, layout.viewportWidth * .8));
  assert.ok(layout.hintsBottom <= layout.viewportHeight, 'precheck hints should fit below the preview notice');
  assert.equal(layout.fit, 'contain');
  assert.match(await page.locator('#inviteLinkHint').textContent(), /Precheck/);
  assert.equal(await page.evaluate(() => window.__previewMediaCalls), 0);
  assert.equal(await page.locator('#startCalibBtn').isDisabled(), true);
  assert.equal(await page.locator('#calibrationIntroStartBtn').isDisabled(), true);
  assert.equal(await page.locator('#hubRunRtBtn').isDisabled(), true);
  await page.locator('#startCalibBtn').evaluate(element => { element.disabled = false; element.click(); });
  assert.equal(await page.locator('#startCalibBtn').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.__previewMediaCalls), 0);
  assert.equal(await page.evaluate(() => window.WECOG_API_BASE), preview.origin);
  await page.locator('#startPrecheckBtn').click();
  await page.waitForFunction(() => window.__previewMediaCalls === 1);
  assert.equal(await page.locator('#fullscreenCalibration').isVisible(), false);
  await page.locator('#localPreviewStop').click();
  await page.locator('#step5.active #startPrecheckBtn').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.__previewMediaCalls), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('#startPrecheckBtn').isVisible(), true);
  await page.goto(preview.origin + '/apps/web/researcher.html');
  await page.locator('#localPreviewNotice').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.documentElement.classList.contains('emocog-auth-pending'));
  assert.equal(await page.locator('button:not(:disabled):not(#localPreviewStop):not(#themeToggle):not(#themeToggleBtn):not(#langRu):not(#langEn):not([data-theme-toggle])').count(), 0);
  await page.goto(closed.origin + PRECHECK_LINK);
  await page.waitForFunction(() => window.__previewParticipantReady);
  assert.equal(await page.locator('#step5').isVisible(), false);
  assert.equal(await page.locator('#localPreviewNotice').count(), 0);
  assert.equal(await page.evaluate(() => window.__previewMediaCalls), 0);
  // A nondeveloper fixture response must also fail the unmodified role gate.
  // Use fresh storage: the canonical runtime legitimately restores local shell checkpoints.
  const roleContext = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => roleContext.close());
  await roleContext.route('**/*', confineRequest);
  await roleContext.addInitScript(denyPhysicalMedia);
  const rolePage = await roleContext.newPage();
  rolePage.on('pageerror', error => errors.push(error.message));
  await rolePage.route('**/auth/me', route => route.fulfill({ json: { user: { id: 'demo-researcher', role: 'researcher' } } }));
  await rolePage.goto(preview.origin + PRECHECK_LINK);
  await rolePage.waitForFunction(() => window.__previewParticipantReady);
  assert.equal(await rolePage.locator('#step5').isVisible(), false);
  assert.equal(await rolePage.evaluate(() => window.__previewMediaCalls), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(network, []);
  assert.deepEqual(errors, []);
});
