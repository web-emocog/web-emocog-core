// Local-only, read-only canonical frontend preview. No env files, DB, or proxy.
// node local-harness/serve-precheck-site.mjs --preview [--port=8081]
import http from 'node:http';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const PARTICIPANT_PATH = '/apps/participant-web/mvp_with_precheck_1-updated.html';
export const PRECHECK_LINK = `${PARTICIPANT_PATH}?developer_module=precheck`;
const BOOTSTRAP_PATH = '/__local_preview__/bootstrap.js';
const TORSO_PILOT_FILES = ['torso-expansion.html', 'torso-expansion.css',
  'torso-expansion-page.mjs', 'torso-expansion-pilot.mjs'].map(file => 'local-harness/' + file);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.task': 'application/octet-stream', '.tflite': 'application/octet-stream',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};
const CSP = "default-src 'self'; connect-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; worker-src 'self' blob:; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'";
const STYLE = `
  html[data-local-site-preview] body { flex-direction:column; align-items:center; justify-content:flex-start; }
  #localPreviewNotice { position:relative; z-index:2147483647; display:block;
    box-sizing:border-box; width:100%; max-width:1100px; flex:none; padding:12px 16px; margin:0 0 16px;
    background:#fff3cb; color:#282016; border:2px solid #9a6b0a;
    font:16px/1.5 sans-serif; text-align:left; overflow-wrap:anywhere; }
  #localPreviewNotice a { color:#123e72; text-decoration:underline; margin-right:12px; }
  #localPreviewNotice button { font:inherit; margin-left:8px; }
  html[data-local-precheck-preview] #startCalibBtn,
  html[data-local-precheck-preview] #fullscreenCalibration,
  html[data-local-precheck-preview] #step6 { display:none !important; }
`;

// Executed before canonical scripts. It does NOT bypass the canonical auth check,
// start media, substitute models, or change any scientific thresholds.
function previewBootstrap() {
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1') {
    throw new Error('Loopback preview only');
  }
  window.WECOG_API_BASE = location.origin;
  window.PROTOCOL_RUN_API_BASE = location.origin;
  window.API_BASE = location.origin;
  window.WECOG_API_ORIGINS = [];
  document.documentElement.dataset.localSitePreview = 'true';
  const participant = location.pathname === '/apps/participant-web/mvp_with_precheck_1-updated.html';
  if (participant) document.documentElement.dataset.localPrecheckPreview = 'true';
  const allowed = new Set(['startPrecheckBtn', 'participantLanguageSelect', 'langRu', 'langEn',
    'themeToggle', 'themeToggleBtn', 'localPreviewStop']);
  function permitted(control) {
    return allowed.has(control.id) || control.matches('[data-theme-toggle]');
  }
  function lockControls() {
    document.querySelectorAll('button,input,select,textarea,[role="button"]').forEach(control => {
      if (permitted(control) || control.closest('#localPreviewNotice')) return;
      if ('disabled' in control && !control.disabled) control.disabled = true;
      if (control.getAttribute('aria-disabled') !== 'true') control.setAttribute('aria-disabled', 'true');
    });
    if (participant) {
      for (const id of ['fullscreenCalibration', 'step6']) {
        const element = document.getElementById(id);
        if (element && !element.inert) element.inert = true;
      }
    }
  }
  function blockAction(event) {
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    const anchor = target?.closest('a');
    let blocked = event.type === 'submit';
    if (anchor) {
      const url = new URL(anchor.href, location.href);
      blocked ||= url.origin !== location.origin || !['http:'].includes(url.protocol);
    }
    const control = target?.closest('button,input,select,textarea,[role="button"]');
    if (control && !permitted(control) && !control.closest('#localPreviewNotice')) blocked = true;
    if (participant && event.type === 'keydown' && !['Tab', 'Escape'].includes(event.key)
      && !anchor && !permitted(target || document.documentElement)) blocked = true;
    if (blocked) { event.preventDefault(); event.stopImmediatePropagation(); }
  }
  for (const type of ['click', 'pointerdown', 'keydown', 'submit']) {
    window.addEventListener(type, blockAction, true);
  }
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('localPreviewStop')?.addEventListener('click', () => location.reload());
    lockControls();
    new MutationObserver(lockControls).observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'aria-disabled'],
    });
  }, { once: true });
}
export const PREVIEW_BOOTSTRAP = `(${previewBootstrap.toString()})();`;

function injectPreview(html) {
  if (!/<head\b[^>]*>/i.test(html) || !/<body\b[^>]*>/i.test(html)) {
    throw new Error('Invalid public HTML');
  }
  return html.replace(/<head\b[^>]*>/i, match => `${match}\n<script src="${BOOTSTRAP_PATH}"></script><style>${STYLE}</style>`)
    .replace(/<body\b[^>]*>/i, match => `${match}
      <aside id="localPreviewNotice" role="note" aria-label="Local preview">
        <strong>LOCAL PREVIEW / DEMO IDENTITY - NOT A REAL BACKEND.</strong>
        Локальный интерфейс сайта и настоящий пречек. API демонстрационный: базы данных, исследований и сохранения на сервер нет.
        Камера включается только кнопкой «Начать проверку». Калибровка и задания отключены.
        Локальные настройки браузера могут сохраняться. Для остановки камеры закройте вкладку или нажмите «Остановить камеру».
        <nav aria-label="Local preview navigation">
          <a id="localPreviewPrecheckLink" href="${PRECHECK_LINK}">Открыть пречек сайта</a>
          <a href="/apps/web/index.html">Главная сайта</a>
          <a href="/apps/web/researcher.html">Кабинет (без данных, только чтение)</a>
          <button type="button" id="localPreviewStop">Остановить камеру</button>
        </nav>
      </aside>`);
}

// Reject traversal BEFORE WHATWG URL normalization (including encoded variants).
function requestPath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('#')) return null;
  const encoded = raw.split('?')[0];
  if (/%2f|%5c/i.test(encoded)) return null;
  let decoded;
  try { decoded = decodeURIComponent(encoded); } catch { return null; }
  if (/[\\\u0000-\u0020\u007f%?:#]/.test(decoded)) return null;
  if (decoded !== '/' && decoded.slice(1).split('/').some(part => !part || part.startsWith('.'))) return null;
  return decoded;
}

async function openPublicFile(root, relative) {
  const pieces = relative.split('/');
  let current = root;
  for (const piece of pieces) {
    if (!piece || piece.startsWith('.')) throw new Error('Not public');
    current = path.join(current, piece);
    if ((await lstat(current)).isSymbolicLink()) throw new Error('Not public');
  }
  const resolved = await realpath(current);
  if (!resolved.startsWith(root + path.sep)) throw new Error('Not public');
  const handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Not public');
    return await handle.readFile();
  } finally { await handle.close(); }
}

export async function createPrecheckSite({ root = SOURCE_ROOT, preview = false, torsoPilot = false } = {}) {
  if (process.env.NODE_ENV === 'production') throw new Error('Preview cannot run in production mode');
  root = await realpath(root);
  const manifest = JSON.parse(await readFile(path.join(root, 'docker/web/public-files.json'), 'utf8'));
  const publicFiles = new Set(manifest.files.filter(file => requestPath('/' + file) && TYPES[path.extname(file)]));
  if (torsoPilot) for (const file of TORSO_PILOT_FILES) publicFiles.add(file);
  // All fixture values are synthetic. No tokens, cookies, memberships or study rows.
  const fixture = new Map([
    ['/auth/me', { preview: true, user: {
      id: 'local-preview-developer', role: 'developer', name: 'LOCAL PREVIEW (demo)',
      email: 'preview@example.invalid',
    } }],
    ['/auth/permissions', { preview: true, role: 'developer', operations: [], can_open_admin_panel: false }],
    ['/projects', []], ['/orgs', []], ['/protocols', []],
  ]);
  const server = http.createServer({ maxHeaderSize: 16384 }, async (req, res) => {
    const head = req.method === 'HEAD';
    function send(status, value, type = 'application/json; charset=utf-8') {
      const body = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length });
      res.end(head ? undefined : body);
    }
    function deny(status, code) { send(status, { error: code, preview }); }
    const pathname = requestPath(req.url);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Local-Preview', preview ? 'fixture-read-only' : 'disabled');
    res.setHeader('Permissions-Policy', `camera=${preview && pathname === PARTICIPANT_PATH ? '(self)' : '()'}, microphone=(), geolocation=()`);
    const address = server.address();
    const expectedHost = `127.0.0.1:${address?.port}`;
    const origin = `http://${expectedHost}`;
    const hostCount = req.rawHeaders.filter((value, i) => i % 2 === 0 && value.toLowerCase() === 'host').length;
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== expectedHost || hostCount !== 1
      || (req.headers.origin !== undefined && req.headers.origin !== origin)
      || Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-') || key === 'x-real-ip')
      || (req.headers['sec-fetch-site'] && !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))) {
      deny(403, 'loopback_same_origin_required'); return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD'); deny(405, 'preview_read_only'); return;
    }
    if (req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')
      || Object.keys(req.headers).some(key => key.includes('method-override'))) {
      deny(400, 'unexpected_request_body_or_override'); return;
    }
    if (!pathname) { deny(400, 'invalid_public_path'); return; }
    if (fixture.has(pathname)) {
      if (!preview) { deny(401, 'preview_disabled'); return; }
      send(200, fixture.get(pathname)); return;
    }
    if (pathname === BOOTSTRAP_PATH) {
      if (!preview) { deny(404, 'not_found'); return; }
      send(200, PREVIEW_BOOTSTRAP, TYPES['.js']); return;
    }
    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!publicFiles.has(relative)) { deny(404, 'not_public_or_fixture_read_not_allowed'); return; }
    if (preview && pathname === PARTICIPANT_PATH && req.url !== PRECHECK_LINK) {
      res.setHeader('Location', PRECHECK_LINK); send(302, 'Use the precheck-only preview link.', 'text/plain'); return;
    }
    try {
      let body = await openPublicFile(root, relative);
      if (preview && path.extname(relative) === '.html' && !TORSO_PILOT_FILES.includes(relative))
        body = injectPreview(body.toString('utf8'));
      send(200, body, TYPES[path.extname(relative)]);
    } catch { deny(404, 'not_public'); }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 1000;
  server.maxRequestsPerSocket = 100;
  // Ignore HOST/PORT env and never bind a wildcard, localhost DNS, or external IP.
  return {
    server,
    async listen(port = 8081) {
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
      });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.includes('--preview') || args.some(arg => !['--preview', '--torso-pilot'].includes(arg) && !/^--port=\d+$/.test(arg))) {
    console.error('Usage: node local-harness/serve-precheck-site.mjs --preview [--torso-pilot] [--port=8081]');
    process.exitCode = 1;
  } else {
    try {
      const torsoPilot = args.includes('--torso-pilot');
      const site = await createPrecheckSite({ preview: true, torsoPilot });
      const portArg = args.find(arg => arg.startsWith('--port='));
      const origin = await site.listen(portArg ? Number(portArg.slice(7)) : 8081);
      console.log('LOCAL PREVIEW ONLY: synthetic developer identity, read-only fixtures, NO real backend/DB.');
      console.log(`Canonical precheck: ${origin}${PRECHECK_LINK}`);
      console.log(`Site home: ${origin}/apps/web/index.html`);
      console.log(`Researcher (empty, read-only): ${origin}/apps/web/researcher.html`);
      if (torsoPilot) console.log(`Local video pilot: ${origin}/local-harness/torso-expansion.html`);
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void site.close(); });
    } catch (error) {
      console.error(`Local preview not started (${error.code === 'EADDRINUSE' ? 'port in use; choose --port' : 'configuration or bind failure'}).`);
      process.exitCode = 1;
    }
  }
}
