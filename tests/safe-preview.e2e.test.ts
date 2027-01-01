import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { VibeCiEngine } from '../server/dist/core/engine.js';
import { startLocalApiServer } from '../server/dist/api/router.js';
import { isPidAlive } from '../server/dist/core/processManager.js';

function sha256File(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function createEcommerceFixture(rootDir: string): { originalDbPath: string; originalDbHash: string } {
  const feDir = path.join(rootDir, 'frontend');
  const beDir = path.join(rootDir, 'backend');
  const migDir = path.join(rootDir, 'migrations');
  fs.mkdirSync(feDir, { recursive: true });
  fs.mkdirSync(beDir, { recursive: true });
  fs.mkdirSync(migDir, { recursive: true });
  fs.mkdirSync(path.join(feDir, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(beDir, 'node_modules'), { recursive: true });

  fs.writeFileSync(path.join(rootDir, '.gitignore'), 'node_modules\n.env\n*.sqlite\n');
  fs.writeFileSync(
    path.join(rootDir, '.env'),
    'STRIPE_LIVE_KEY=sk_live_NEVER_COPY_TO_PREVIEW\nSMTP_PASS=prod_email_secret\nDATABASE_URL=sqlite://backend/original-prod.sqlite\n'
  );
  fs.writeFileSync(path.join(rootDir, '.env.example'), 'PORT=3000\nSQLITE_DB_PATH=./app.sqlite\nPAYMENT_SANDBOX_URL=\nEMAIL_CAPTURE_URL=\n');

  fs.writeFileSync(
    path.join(migDir, '001_ecommerce.sql'),
    `
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      stock INTEGER NOT NULL DEFAULT 10
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cart_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      total_cents INTEGER NOT NULL,
      payment_tx_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      rating INTEGER NOT NULL,
      comment TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO products (name, price_cents, stock) VALUES ('Mechanical Keyboard', 12900, 15);
    INSERT INTO products (name, price_cents, stock) VALUES ('Ergonomic Mouse', 7900, 25);
    `
  );

  const originalDbPath = path.join(beDir, 'original-prod.sqlite');
  const origDb = new DatabaseSync(originalDbPath);
  origDb.exec(fs.readFileSync(path.join(migDir, '001_ecommerce.sql'), 'utf8'));
  origDb.prepare('INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)').run('real.customer@prod.example', 'Real Prod Customer', 'hashed_prod');
  origDb.prepare('INSERT INTO orders (user_id, total_cents, payment_tx_id, status, created_at) VALUES (1, 12900, ?, ?, ?)').run(
    'ch_live_original_order',
    'paid',
    '2026-12-01T00:00:00.000Z'
  );
  origDb.close();
  const originalDbHash = sha256File(originalDbPath);

  fs.writeFileSync(
    path.join(feDir, 'package.json'),
    JSON.stringify(
      {
        name: 'ecom-frontend',
        version: '1.0.0',
        type: 'module',
        dependencies: { react: '^18.3.1', vite: '^6.0.0' },
        scripts: { start: 'node server.mjs' },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(feDir, 'server.mjs'),
    `import http from 'node:http';
const port = Number(process.env.PORT || 3001);
const server = http.createServer((req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Set-Cookie': 'preview_pref=dark; Path=/; Domain=localhost; HttpOnly',
  });
  res.end('<!doctype html><html><body><div id="root"><h1>VibeShop E-Commerce Storefront</h1><p>UNCOMMITTED_BANNER_MARKER</p></div></body></html>');
});
server.listen(port, '127.0.0.1', () => console.log('Frontend listening on ' + port));
`
  );

  fs.writeFileSync(
    path.join(beDir, 'package.json'),
    JSON.stringify(
      {
        name: 'ecom-backend',
        version: '1.0.0',
        type: 'module',
        main: 'server.mjs',
        dependencies: { express: '^4.21.0', stripe: '^16.0.0', nodemailer: '^6.9.0' },
        scripts: { start: 'node server.mjs' },
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    path.join(beDir, 'server.mjs'),
    `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const port = Number(process.env.PORT || 3002);
const dbPath = process.env.SQLITE_DB_PATH || './original-prod.sqlite';
const sandboxToken = process.env.VIBECI_SANDBOX_TOKEN || '';
const db = new DatabaseSync(dbPath);
const sessions = new Map();
const receivedInboundWebhooks = [];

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

function send(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  const method = (req.method || 'GET').toUpperCase();

  if (url === '/api/health' && method === 'GET') {
    const count = db.prepare('SELECT COUNT(*) as c FROM products').get();
    return send(res, 200, {
      status: 'ok',
      database: 'connected',
      productsCount: count.c,
      previewMode: process.env.VIBECI_PREVIEW === 'true',
      leakedParentStripeKey: Boolean(process.env.STRIPE_SECRET_KEY),
      leakedParentProdDb: Boolean(process.env.PARENT_PROD_SECRET),
      hasVibeCiAuthLeak: Boolean(process.env.VIBECI_TOKEN || process.env.VIBECI_CSRF),
    });
  }

  if (url === '/sse/ping' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('data: {"ok":true,"stream":"preview-sse"}\\n\\n');
    res.end();
    return;
  }

  if (url === '/webhooks/payment' && method === 'POST') {
    const body = await readJson(req);
    const sig = String(req.headers['x-vibeci-webhook-signature'] || '');
    receivedInboundWebhooks.push({ event: body.event, sig });
    return send(res, 200, { received: true, count: receivedInboundWebhooks.length });
  }

  if (url === '/api/products' && method === 'GET') {
    const products = db.prepare('SELECT * FROM products ORDER BY id ASC').all();
    return send(res, 200, { products });
  }

  if ((url === '/api/auth/register' || url === '/auth/register') && method === 'POST') {
    const body = await readJson(req);
    const hash = crypto.createHash('sha256').update(String(body.password || '')).digest('hex');
    const info = db.prepare('INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)').run(
      String(body.email), String(body.name || 'Customer'), hash
    );
    return send(res, 201, { user: { id: Number(info.lastInsertRowid), email: body.email, name: body.name } });
  }

  if ((url === '/api/auth/login' || url === '/auth/login') && method === 'POST') {
    const body = await readJson(req);
    const hash = crypto.createHash('sha256').update(String(body.password || '')).digest('hex');
    const user = db.prepare('SELECT id, email, name FROM users WHERE email = ? AND password_hash = ?').get(String(body.email), hash);
    if (!user) return send(res, 401, { error: 'Invalid credentials' });
    const token = crypto.randomBytes(16).toString('hex');
    sessions.set(token, user);
    return send(res, 200, { token, user }, { 'Set-Cookie': 'shop_sid=' + token + '; Path=/; Domain=.localhost; HttpOnly' });
  }

  const authHeader = String(req.headers['authorization'] || '').replace(/^Bearer\\s+/i, '');
  const currentUser = sessions.get(authHeader);

  if (url === '/api/cart' && method === 'POST') {
    if (!currentUser) return send(res, 401, { error: 'Login required' });
    const body = await readJson(req);
    const existing = db.prepare('SELECT * FROM cart_items WHERE user_id = ? AND product_id = ?').get(currentUser.id, Number(body.productId));
    if (existing) {
      db.prepare('UPDATE cart_items SET quantity = ? WHERE id = ?').run(Number(body.quantity || 1), existing.id);
    } else {
      db.prepare('INSERT INTO cart_items (user_id, product_id, quantity) VALUES (?, ?, ?)').run(
        currentUser.id, Number(body.productId), Number(body.quantity || 1)
      );
    }
    const items = db.prepare('SELECT c.*, p.name, p.price_cents FROM cart_items c JOIN products p ON p.id = c.product_id WHERE c.user_id = ?').all(currentUser.id);
    return send(res, 200, { items });
  }

  if (url === '/api/cart' && method === 'GET') {
    if (!currentUser) return send(res, 401, { error: 'Login required' });
    const items = db.prepare('SELECT c.*, p.name, p.price_cents FROM cart_items c JOIN products p ON p.id = c.product_id WHERE c.user_id = ?').all(currentUser.id);
    return send(res, 200, { items });
  }

  if (url === '/api/checkout' && method === 'POST') {
    if (!currentUser) return send(res, 401, { error: 'Login required' });
    const body = await readJson(req);
    const items = db.prepare('SELECT c.*, p.price_cents FROM cart_items c JOIN products p ON p.id = c.product_id WHERE c.user_id = ?').all(currentUser.id);
    if (items.length === 0) return send(res, 400, { error: 'Cart is empty' });
    const totalCents = items.reduce((sum, i) => sum + Number(i.price_cents) * Number(i.quantity), 0);

    const payRes = await fetch(process.env.PAYMENT_SANDBOX_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VibeCI-Sandbox-Token': sandboxToken },
      body: JSON.stringify({
        amount: totalCents / 100,
        currency: 'USD',
        customerEmail: currentUser.email,
        simulateOutcome: body.simulateOutcome || 'succeeded',
      }),
    });
    const payJson = await payRes.json();
    if (!payJson.ok) return send(res, 402, { error: payJson.error || 'Sandbox payment failed', status: payJson.status });

    const now = new Date().toISOString();
    const info = db.prepare('INSERT INTO orders (user_id, total_cents, payment_tx_id, status, created_at) VALUES (?, ?, ?, ?, ?)').run(
      currentUser.id, totalCents, payJson.transactionId, 'confirmed', now
    );
    const orderId = Number(info.lastInsertRowid);
    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(currentUser.id);

    if (process.env.STORAGE_DIR) {
      fs.writeFileSync(path.join(process.env.STORAGE_DIR, 'receipt-' + orderId + '.txt'), 'Order #' + orderId + ' total=' + totalCents);
    }

    await fetch(process.env.EMAIL_CAPTURE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VibeCI-Sandbox-Token': sandboxToken },
      body: JSON.stringify({
        to: currentUser.email,
        subject: 'Order Confirmation #' + orderId,
        body: 'Thank you for your test order #' + orderId,
      }),
    });

    await fetch(process.env.WEBHOOK_CAPTURE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VibeCI-Sandbox-Token': sandboxToken },
      body: JSON.stringify({ event: 'order.created', orderId, totalCents }),
    });

    return send(res, 201, { order: { id: orderId, totalCents, paymentTxId: payJson.transactionId, status: 'confirmed' } });
  }

  if (url === '/api/orders' && method === 'GET') {
    if (!currentUser) return send(res, 401, { error: 'Login required' });
    const orders = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC').all(currentUser.id);
    return send(res, 200, { orders });
  }

  if (url === '/api/reviews' && method === 'POST') {
    if (!currentUser) return send(res, 401, { error: 'Login required' });
    const body = await readJson(req);
    const info = db.prepare('INSERT INTO reviews (user_id, product_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)').run(
      currentUser.id, Number(body.productId), Number(body.rating || 5), String(body.comment || ''), new Date().toISOString()
    );
    return send(res, 201, { review: { id: Number(info.lastInsertRowid), productId: body.productId, rating: body.rating, comment: body.comment } });
  }

  if (url === '/api/reviews' && method === 'GET') {
    const reviews = db.prepare('SELECT * FROM reviews ORDER BY id DESC').all();
    return send(res, 200, { reviews });
  }

  send(res, 404, { error: 'Not found' });
});

server.listen(port, '127.0.0.1', () => console.log('Backend listening on ' + port + ' using DB ' + dbPath));
`
  );

  return { originalDbPath, originalDbHash };
}

async function rawHttpStatus(port: number, opts: { path: string; host: string; origin?: string; token?: string }): Promise<number> {
  return await new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: opts.host };
    if (opts.origin) headers.Origin = opts.origin;
    if (opts.token) headers['X-VibeCI-Token'] = opts.token;
    const req = http.request({ hostname: '127.0.0.1', port, path: opts.path, method: 'GET', headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  // Pollute parent process.env deliberately to PROVE strictPreviewEnv blocks inheritance!
  process.env.STRIPE_SECRET_KEY = 'sk_live_PARENT_SHELL_MUST_NOT_LEAK';
  process.env.PARENT_PROD_SECRET = 'parent_secret_must_not_leak';

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-safe-preview-28-'));
  const dataDir = path.join(tmpRoot, 'vibeci-data');
  const ecomDir = path.join(tmpRoot, 'vibeshop-ecom');
  const { originalDbPath, originalDbHash } = createEcommerceFixture(ecomDir);

  const pgDir = path.join(tmpRoot, 'pg-shop');
  fs.mkdirSync(pgDir, { recursive: true });
  fs.writeFileSync(path.join(pgDir, 'package.json'), JSON.stringify({ name: 'pg-shop', dependencies: { express: '^4.21.0', pg: '^8.13.0' }, scripts: { start: 'node index.mjs' } }));
  fs.writeFileSync(path.join(pgDir, 'index.mjs'), 'console.log("pg");');

  const hardcodedDbDir = path.join(tmpRoot, 'hardcoded-db-app');
  fs.mkdirSync(hardcodedDbDir, { recursive: true });
  fs.writeFileSync(path.join(hardcodedDbDir, 'package.json'), JSON.stringify({ name: 'hc-app', dependencies: { express: '^4.21.0' }, scripts: { start: 'node index.mjs' } }));
  fs.writeFileSync(path.join(hardcodedDbDir, 'index.mjs'), 'const url = "postgresql://admin:pass@prod.rds.amazonaws.com:5432/shop";\n');

  let engine = await VibeCiEngine.create(dataDir);
  let api = await startLocalApiServer({ engine, port: 0 });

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
    return { status: res.status, data, raw: text };
  };

  try {
    // TESTS 1–3: Connect E-Commerce monorepo, verify readiness & working-tree snapshot + exclusion report
    console.log('SP-TESTS 1–6: Working-tree snapshot, exclusion report, isolated SQLite + migrations, strict env allowlist...');
    const conn = await req('/api/projects/connect-local', {
      method: 'POST',
      body: JSON.stringify({ localPath: ecomDir, name: 'VibeShop E-Commerce', frontendSubdir: 'frontend', backendSubdir: 'backend' }),
    });
    assert.equal(conn.status, 200);
    const projectId = conn.data.project.id as string;

    const startRes = await req(`/api/projects/${projectId}/preview/start`, { method: 'POST', body: '{}' });
    assert.equal(startRes.status, 200);
    const pv = startRes.data.preview;
    const previewUrl = pv.previewUrl as string;
    assert.equal(pv.running, true);
    assert.equal(pv.frontendStatus, 'up');
    assert.equal(pv.backendStatus, 'up');
    assert.equal(pv.databaseStatus, 'connected');
    assert.ok(previewUrl.includes('localhost:'), `Expected .preview.localhost or localhost URL, got ${previewUrl}`);
    assert.ok(pv.manifest.exclusionReport.suspectedSecrets.includes('.env'));
    assert.ok(pv.manifest.exclusionReport.suspectedDbFiles.some((f: string) => f.includes('original-prod.sqlite')));
    assert.equal(fs.existsSync(path.join(pv.workspaceDir, '.env')), false);
    assert.equal(fs.existsSync(path.join(pv.workspaceDir, 'backend', 'original-prod.sqlite')), false);
    assert.equal(sha256File(originalDbPath), originalDbHash);

    // TEST 10: Verify ZERO parent shell process.env leakage (STRIPE_SECRET_KEY / PARENT_PROD_SECRET)
    const healthJson = (await (await fetch(`${previewUrl}/api/health`)).json()) as any;
    assert.equal(healthJson.leakedParentStripeKey, false, 'Preview child MUST NOT inherit parent STRIPE_SECRET_KEY');
    assert.equal(healthJson.leakedParentProdDb, false, 'Preview child MUST NOT inherit parent PARENT_PROD_SECRET');
    assert.equal(healthJson.hasVibeCiAuthLeak, false, 'Preview child MUST NOT inherit VibeCI auth tokens');
    console.log('  PASS');

    // TESTS 7–13: Uncommitted working-tree HTML, Host-only Set-Cookie stripping, invalid Host 403, SSE proxy, custom /auth/* routing
    console.log('SP-TESTS 7–13: Uncommitted working tree, Host-only cookies, Host validation, SSE proxy, & custom /auth/* routes...');
    const homeResp = await fetch(previewUrl);
    const homeHtml = await homeResp.text();
    assert.ok(homeHtml.includes('UNCOMMITTED_BANNER_MARKER'), 'Preview snapshot must include current uncommitted files');
    const feSetCookie = homeResp.headers.get('set-cookie') || '';
    assert.ok(feSetCookie.includes('preview_pref=dark'));
    assert.ok(!/domain=/i.test(feSetCookie), 'Preview gateway MUST strip Domain= attribute for host-only cookies!');

    const gwPort = pv.manifest.gatewayPort as number;
    assert.equal(await rawHttpStatus(gwPort, { path: '/', host: `evil.attacker.com:${gwPort}` }), 403, 'Preview gateway must reject spoofed Host');

    const sseText = await (await fetch(`${previewUrl}/sse/ping`)).text();
    assert.ok(sseText.includes('"stream":"preview-sse"'), 'Preview gateway must proxy SSE streams cleanly');

    // Unauthenticated call to sandbox server must return 401
    const unauthSandbox = await fetch(`${pv.sandboxUrl}/sandbox/payments/charge`, { method: 'POST', body: '{}' });
    assert.equal(unauthSandbox.status, 401, 'Sandbox capture server must require per-session X-VibeCI-Sandbox-Token');
    console.log('  PASS');

    // TESTS 14–21: Full E-Commerce workflow (register/login on /auth/*, cart, declined payment, succeeded checkout, order, review, outbound & inbound webhooks, original DB untouched)
    console.log('SP-TESTS 14–21: Full E-Commerce workflow (auth, cart, payment outcomes, order, review, outbound/inbound webhooks)...');
    const prodJson = (await (await fetch(`${previewUrl}/api/products`)).json()) as any;
    const firstProduct = prodJson.products[0];

    const reg = await fetch(`${previewUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'buyer@preview.local', name: 'Preview Buyer', password: 'SecretPassword99!' }),
    });
    assert.equal(reg.status, 201);

    const login = await fetch(`${previewUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'buyer@preview.local', password: 'SecretPassword99!' }),
    });
    assert.equal(login.status, 200);
    const loginCookie = login.headers.get('set-cookie') || '';
    assert.ok(!/domain=/i.test(loginCookie), 'Backend login Set-Cookie must also be host-only!');
    const { token: buyerToken } = (await login.json()) as any;

    await fetch(`${previewUrl}/api/cart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${buyerToken}` },
      body: JSON.stringify({ productId: firstProduct.id, quantity: 2 }),
    });

    // Test simulated declined payment outcome first!
    const declinedCheckout = await fetch(`${previewUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${buyerToken}` },
      body: JSON.stringify({ simulateOutcome: 'declined' }),
    });
    assert.equal(declinedCheckout.status, 402, 'Simulated declined payment must fail checkout cleanly');

    // Now complete succeeded checkout!
    const okCheckout = await fetch(`${previewUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${buyerToken}` },
      body: JSON.stringify({ simulateOutcome: 'succeeded' }),
    });
    assert.equal(okCheckout.status, 201);

    await fetch(`${previewUrl}/api/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${buyerToken}` },
      body: JSON.stringify({ productId: firstProduct.id, rating: 5, comment: 'Verified review!' }),
    });

    // Simulate INBOUND webhook from VibeCI into preview app!
    const inWh = await req(`/api/projects/${projectId}/preview/simulate-webhook`, {
      method: 'POST',
      body: JSON.stringify({ webhookPath: '/webhooks/payment', eventName: 'charge.succeeded', payload: { orderId: 1 } }),
    });
    assert.equal(inWh.status, 200);
    assert.equal(inWh.data.ok, true);
    assert.ok(inWh.data.signature.startsWith('sha256='));

    // Verify original DB untouched!
    assert.equal(sha256File(originalDbPath), originalDbHash, 'Original DB bytes MUST remain 100% unchanged');
    console.log('  PASS');

    // TESTS 22–24: Paginated & searchable Data Inspector + sensitive-field redaction + Management API isolation + Quiesced Reset Test Data
    console.log('SP-TESTS 22–24: Data Inspector (search/redaction), Management API isolation, & Quiesced Reset Test Data...');
    const inspRes = await req(`/api/projects/${projectId}/preview/inspector?page=1&pageSize=5&q=buyer@preview.local`);
    const insp = inspRes.data.inspector;
    const usersTable = insp.tables.find((t: any) => t.name === 'users');
    assert.equal(usersTable.rowCount, 1);
    assert.equal(usersTable.sampleRows[0].password_hash, '[REDACTED]', 'Password hashes MUST be redacted in Data Inspector');
    assert.equal(insp.capturedEvents.payments.length, 2); // 1 declined + 1 succeeded
    assert.equal(insp.capturedEvents.emails.length, 1);
    assert.equal(insp.capturedEvents.webhooks.length, 2); // 1 outbound + 1 inbound!
    assert.equal(insp.temporaryFilesCount, 1);

    // Cross-origin preview -> VibeCI management API must return 403
    assert.equal(
      await rawHttpStatus(api.port, { path: '/api/projects', host: `127.0.0.1:${api.port}`, origin: previewUrl, token: api.token }),
      403
    );

    // Quiesced Reset Test Data -> orders/users/reviews reset to 0 while products restored to 2!
    const resetRes = await req(`/api/projects/${projectId}/preview/reset-data`, { method: 'POST', body: '{}' });
    assert.equal(resetRes.status, 200);
    const afterResetInsp = (await req(`/api/projects/${projectId}/preview/inspector`)).data.inspector;
    assert.equal(afterResetInsp.tables.find((t: any) => t.name === 'orders')?.rowCount, 0);
    assert.equal(afterResetInsp.tables.find((t: any) => t.name === 'products')?.rowCount, 2);
    assert.equal(afterResetInsp.capturedEvents.payments.length, 0);
    console.log('  PASS');

    // TESTS 25–28: VibeCI Restart Recovery, Full Cleanup, Unsupported DB Fail-Closed, Hardcoded Prod DB Block, & Egress Guard
    console.log('SP-TESTS 25–28: Restart Recovery, Cleanup, Postgres Fail-Closed, Hardcoded DB Block, & Egress Guard...');
    const resetPv = resetRes.data.preview;
    const liveBePid = resetPv.backendPid as number;
    const liveFePid = resetPv.frontendPid as number;

    // Simulate VibeCI restart while preview is alive
    await api.close();
    await engine.repo.close();
    engine = await VibeCiEngine.create(dataDir);
    api = await startLocalApiServer({ engine, port: 0 });
    const rec = await req(`/api/projects/${projectId}/preview/health`);
    assert.equal(rec.data.preview.lifecycleState, 'RECOVERED');
    assert.equal(rec.data.preview.running, true);

    const stopRes = await req(`/api/projects/${projectId}/preview/stop`, { method: 'POST', body: '{}' });
    assert.equal(stopRes.data.cleanup.processesStopped, true);
    assert.equal(stopRes.data.cleanup.databaseRemoved, true);
    assert.equal(stopRes.data.cleanup.workspaceRemoved, true);
    assert.equal(isPidAlive(liveBePid), false);
    assert.equal(isPidAlive(liveFePid), false);

    // Unsupported Postgres fail-closed
    const pgConn = await req('/api/projects/connect-local', { method: 'POST', body: JSON.stringify({ localPath: pgDir, name: 'PG Shop' }) });
    const pgStart = await req(`/api/projects/${pgConn.data.project.id}/preview/start`, { method: 'POST', body: '{}' });
    assert.equal(pgStart.status, 400);
    assert.ok(pgStart.data.error.includes('DATABASE ISOLATION NOT CONFIGURED'));

    // Hardcoded production DB URL fail-closed!
    const hcConn = await req('/api/projects/connect-local', { method: 'POST', body: JSON.stringify({ localPath: hardcodedDbDir, name: 'Hardcoded DB App' }) });
    const hcReady = await req(`/api/projects/${hcConn.data.project.id}/preview/readiness`);
    assert.equal(hcReady.data.readiness.readyToLaunch, false);
    assert.ok(hcReady.data.readiness.blockedReason.includes('HARDCODED PRODUCTION DATABASE URL'));

    // Egress guard check in isolated_sandbox mode
    const eg = await req(`/api/projects/${projectId}/preview/egress-check`, {
      method: 'POST',
      body: JSON.stringify({ targetUrl: 'https://api.stripe.com/v1/charges', executionMode: 'isolated_sandbox' }),
    });
    assert.equal(eg.data.allowed, false);
    console.log('  PASS');

    console.log('\n✅ ALL 28 SAFE PREVIEW E-COMMERCE ACCEPTANCE TESTS PASSED SUCCESSFULLY!');
  } finally {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.PARENT_PROD_SECRET;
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
  console.error('\n❌ SAFE PREVIEW E2E TEST FAILED:', err);
  process.exit(1);
});
