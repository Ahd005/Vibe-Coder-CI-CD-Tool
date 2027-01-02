import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VibeCiEngine } from '../server/dist/core/engine.js';
import { startLocalApiServer } from '../server/dist/api/router.js';

function createInteractiveStorefrontFixture(dir: string): void {
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'playwright-ecom-fixture',
        version: '1.0.0',
        type: 'module',
        main: 'server.mjs',
        dependencies: { express: '^4.21.0', react: '^18.3.1' },
        scripts: {
          build: 'node -e "console.log(\'BUILD_OK\')"',
          test: 'node -e "console.log(\'UNIT_TEST_OK\')"',
          start: 'node server.mjs',
        },
      },
      null,
      2
    )
  );

  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n.env\n*.sqlite\n');
  fs.writeFileSync(
    path.join(dir, 'migrations', '001_shop.sql'),
    `
    CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cart_items (id INTEGER PRIMARY KEY AUTOINCREMENT, product TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, total_cents INTEGER NOT NULL, tx_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, comment TEXT NOT NULL);
    `
  );

  fs.writeFileSync(path.join(dir, 'mode.txt'), 'CLEAN');

  fs.writeFileSync(
    path.join(dir, 'server.mjs'),
    `import http from 'node:http';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const port = Number(process.env.PORT || 3000);
const db = new DatabaseSync(process.env.SQLITE_DB_PATH || './fallback.sqlite');
const sandboxToken = process.env.VIBECI_SANDBOX_TOKEN || '';

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  const method = (req.method || 'GET').toUpperCase();
  const mode = fs.readFileSync('./mode.txt', 'utf8').trim();

  if (url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', database: 'connected' }));
  }

  if (url === '/api/register' && method === 'POST') {
    const b = await readJson(req);
    db.prepare('INSERT INTO users (email) VALUES (?)').run(String(b.email || 'user@test.local'));
    res.writeHead(201, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url === '/api/cart' && method === 'POST') {
    db.prepare('INSERT INTO cart_items (product) VALUES (?)').run('Keyboard');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url === '/api/checkout' && method === 'POST') {
    const payRes = await fetch(process.env.PAYMENT_SANDBOX_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VibeCI-Sandbox-Token': sandboxToken },
      body: JSON.stringify({ amount: 129, currency: 'USD' }),
    });
    const pay = await payRes.json();
    db.prepare('INSERT INTO orders (total_cents, tx_id) VALUES (?, ?)').run(12900, pay.transactionId);
    res.writeHead(201, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, txId: pay.transactionId }));
  }

  if (url === '/api/reviews' && method === 'POST') {
    const b = await readJson(req);
    db.prepare('INSERT INTO reviews (comment) VALUES (?)').run(String(b.comment || 'nice'));
    res.writeHead(201, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url === '/product/1') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html><body style="font-family:sans-serif;padding:24px;"><h1>Mechanical Keyboard Detail</h1><a href="/">Back</a></body></html>');
  }

  if (url === '/missing-image.png') {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }

  const brokenBlock = mode === 'BUGGY'
    ? '<img src="/missing-image.png" alt="Broken Banner" /><script>console.error("INTENTIONAL_UI_CONSOLE_BUG");</script><h2 style="color:red;">VISUAL_CHANGE_V2</h2>'
    : '<h2>Clean Storefront V1</h2>';

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(\`<!doctype html>
<html>
<head><meta name="viewport" content="width=device-width,initial-scale=1" /><title>VibeShop Playwright Fixture</title></head>
<body style="font-family:system-ui;max-width:720px;margin:0 auto;padding:20px;">
  <h1>VibeShop Storefront</h1>
  \${brokenBlock}
  <nav><a href="/product/1">View Keyboard Details</a></nav>
  <form id="regForm" style="margin:12px 0;">
    <input data-testid="register-email" type="email" placeholder="email" />
    <input data-testid="register-password" type="password" placeholder="password" />
    <button data-testid="register-submit" type="submit">Register</button>
  </form>
  <button data-testid="add-to-cart" id="addBtn">Add to Cart</button>
  <button data-testid="checkout-submit" id="checkoutBtn">Place Order</button>
  <div id="status"></div>
  <div style="margin-top:12px;">
    <textarea data-testid="review-comment" id="revText"></textarea>
    <button data-testid="review-submit" id="revBtn">Submit Review</button>
  </div>
  <script>
    document.getElementById('regForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.querySelector('[data-testid="register-email"]').value;
      await fetch('/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
      document.getElementById('status').textContent = 'Registered';
    });
    document.getElementById('addBtn').addEventListener('click', async () => {
      await fetch('/api/cart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      document.getElementById('status').textContent = 'Added to cart';
    });
    document.getElementById('checkoutBtn').addEventListener('click', async () => {
      await fetch('/api/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      document.getElementById('status').textContent = 'Order Confirmed';
    });
    document.getElementById('revBtn').addEventListener('click', async () => {
      const comment = document.getElementById('revText').value;
      await fetch('/api/reviews', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ comment }) });
      document.getElementById('status').textContent = 'Review Saved';
    });
  </script>
</body>
</html>\`);
});

server.listen(port, '127.0.0.1', () => console.log('Storefront ready on ' + port));
`
  );
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-quality-agent-'));
  const dataDir = path.join(tmpRoot, 'data');
  const appDir = path.join(tmpRoot, 'storefront');
  createInteractiveStorefrontFixture(appDir);

  const engine = await VibeCiEngine.create(dataDir);
  const api = await startLocalApiServer({ engine, port: 0 });

  const req = async (p: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const res = await fetch(`${api.url}${p}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'X-VibeCI-Token': api.token,
        ...(method !== 'GET' ? { 'X-VibeCI-CSRF': api.csrfToken } : {}),
      },
    });
    const text = await res.text();
    let data: any;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };

  try {
    console.log('QA-TEST 1: Connect interactive storefront & check Project Health & Readiness...');
    const conn = await req('/api/projects/connect-local', {
      method: 'POST',
      body: JSON.stringify({ localPath: appDir, name: 'Playwright Storefront' }),
    });
    const projectId = conn.data.project.id as string;
    const ready = await req(`/api/projects/${projectId}/quality/readiness`);
    assert.equal(ready.status, 200);
    assert.ok(ready.data.readiness.plainLanguageSummary.length > 20);
    assert.equal(ready.data.readiness.items.find((i: any) => i.component.includes('Playwright'))?.status, 'Ready');
    console.log('  PASS');

    console.log('QA-TEST 2: Run One-Click TEST MY APPLICATION (Build + Test + Safe Preview + Real Playwright Browser Flows + PNG Screenshots)...');
    // Seed a fresh local npm vulnerability cache so security coverage is genuinely complete without false-green shortcuts
    const cacheRes = await req('/api/security/vuln-cache', {
      method: 'POST',
      body: JSON.stringify({ ecosystem: 'npm', advisories: [] }),
    });
    assert.equal(cacheRes.status, 200);
    const qaRes = await req(`/api/projects/${projectId}/quality/test-my-app`, {
      method: 'POST',
      body: JSON.stringify({ domainPack: 'ecommerce' }),
    });
    assert.equal(qaRes.status, 200);
    const qa = qaRes.data.run;
    assert.equal(qa.status, 'passed');
    assert.equal(qa.pipelineStatus, 'passed');
    assert.equal(qa.previewRunning, true);
    assert.ok(qa.browserReport && qa.browserReport.status === 'passed');
    assert.ok(qa.browserReport.pagesVisited.length >= 2, 'Playwright must visit homepage + product detail link');
    assert.ok(qa.browserReport.screenshots.length >= 4, 'Must capture Desktop, Mobile, Post-Checkout, and Post-Review screenshots');
    assert.equal(qa.browserReport.consoleErrors.length, 0);
    assert.equal(qa.browserReport.brokenImages.length, 0);

    // Verify real PNG screenshot served via authenticated endpoint (magic bytes 89 50 4E 47)
    const firstShot = qa.browserReport.screenshots[0];
    const imgRes = await fetch(
      `${api.url}/api/projects/${projectId}/browser-tests/${qa.browserReport.id}/screenshots/${firstShot.fileName}?token=${api.token}`
    );
    assert.equal(imgRes.status, 200);
    const imgBytes = new Uint8Array(await imgRes.arrayBuffer());
    assert.equal(imgBytes[0], 0x89);
    assert.equal(imgBytes[1], 0x50);
    assert.equal(imgBytes[2], 0x4e);
    assert.equal(imgBytes[3], 0x47);

    // Verify Playwright's real clicks ACTUALLY created user, cart item, sandbox order, and review in isolated preview SQLite DB!
    const insp = (await req(`/api/projects/${projectId}/preview/inspector`)).data.inspector;
    assert.equal(insp.tables.find((t: any) => t.name === 'users')?.rowCount, 1);
    assert.equal(insp.tables.find((t: any) => t.name === 'orders')?.rowCount, 1);
    assert.equal(insp.tables.find((t: any) => t.name === 'reviews')?.rowCount, 1);
    assert.equal(insp.capturedEvents.payments.length, 1);
    console.log('  PASS');

    console.log('QA-TEST 3: Inject broken image, console error, & visual change -> verify Playwright catches all 3 + visual diff...');
    fs.writeFileSync(path.join(appDir, 'mode.txt'), 'BUGGY');
    await req(`/api/projects/${projectId}/preview/restart`, { method: 'POST', body: '{}' });
    const br2Res = await req(`/api/projects/${projectId}/browser-tests/run`, { method: 'POST', body: '{}' });
    assert.equal(br2Res.status, 200);
    const br2 = br2Res.data.report;
    assert.equal(br2.status, 'failed');
    assert.ok(br2.consoleErrors.some((e: any) => e.text.includes('INTENTIONAL_UI_CONSOLE_BUG')));
    assert.ok(br2.brokenImages.some((i: any) => i.src.includes('missing-image.png')));
    assert.ok(br2.failedNetworkRequests.some((r: any) => r.status === 404));
    const homeDesktopShot = br2.screenshots.find((s: any) => s.label === 'Homepage' && s.viewport === 'desktop');
    assert.equal(homeDesktopShot.visualChangedFromPrevious, true, 'Visual regression diff must detect homepage visual change!');

    const issuesRes = await req(`/api/projects/${projectId}/issues`);
    assert.ok(issuesRes.data.issues.some((i: any) => i.description.includes('INTENTIONAL_UI_CONSOLE_BUG')));
    assert.ok(issuesRes.data.issues.some((i: any) => i.description.includes('Broken image detected')));
    console.log('  PASS');

    console.log('\n✅ ALL REAL PLAYWRIGHT BROWSER & QUALITY AGENT TESTS PASSED!');
  } finally {
    await api.close();
    await engine.shutdown();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore temp lock
    }
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('\n❌ QUALITY AGENT / PLAYWRIGHT E2E TEST FAILED:', err);
  process.exit(1);
});
