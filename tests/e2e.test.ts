import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { VibeCiEngine } from '../server/dist/core/engine.js';
import { startLocalApiServer } from '../server/dist/api/router.js';
import { isPidAlive } from '../server/dist/core/processManager.js';

/**
 * Creates a real, runnable React + Express-style Node + SQLite fixture application
 * with a healthy endpoint, an intentionally broken endpoint, a build step, a .env file
 * (which MUST be excluded from staged deployment artifacts), and an intentional test failure.
 */
function createFixtureApp(appDir: string): void {
  fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'migrations'), { recursive: true });

  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: 'vibe-react-express-fixture',
        version: '1.0.0',
        type: 'module',
        main: 'src/server.mjs',
        dependencies: {
          react: '^18.3.1',
          express: '^4.21.0',
        },
        scripts: {
          build: 'node -e "import(\'./src/calc.mjs\').then(() => console.log(\'FRONTEND_BACKEND_BUILD_OK\'))"',
          test: 'node --test tests/app.test.mjs',
          start: 'node src/server.mjs',
        },
      },
      null,
      2
    )
  );

  // Pretend node_modules exists so install stage isn't needed in offline fixture
  fs.mkdirSync(path.join(appDir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(appDir, '.gitignore'), 'node_modules\n.env\n*.sqlite\n');
  fs.writeFileSync(path.join(appDir, '.env'), 'LOCAL_DEV_SECRET=super_private_env_value_never_stage\n');
  fs.writeFileSync(path.join(appDir, '.env.example'), 'PORT=3000\nSQLITE_DB_PATH=./app.sqlite\n');
  fs.writeFileSync(
    path.join(appDir, 'migrations', '001_init.sql'),
    'CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);\n'
  );

  // Intentional bug initially in calc.mjs (subtraction instead of addition)
  fs.writeFileSync(
    path.join(appDir, 'src', 'calc.mjs'),
    `export function sumPrices(a, b) {\n  return a - b;\n}\nexport const RELEASE_TAG = 'RELEASE_V1';\n`
  );

  fs.writeFileSync(
    path.join(appDir, 'src', 'server.mjs'),
    `import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { RELEASE_TAG } from './calc.mjs';

const port = Number(process.env.PORT || 3000);
const dbPath = process.env.SQLITE_DB_PATH || './dev-local.sqlite';
const db = new DatabaseSync(dbPath);
db.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
const c = db.prepare('SELECT COUNT(*) as n FROM items').get();
if (c.n === 0) db.prepare('INSERT INTO items (name) VALUES (?)').run('Seed item');

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/api/health') {
    const count = db.prepare('SELECT COUNT(*) as n FROM items').get();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', database: 'connected', items: count.n, release: RELEASE_TAG }));
    return;
  }
  if (url === '/api/broken') {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Intentional broken API endpoint for diagnostic check' }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body><div id="root"><h1>Vibe Fixture (' + RELEASE_TAG + ')</h1></div></body></html>');
});

server.listen(port, '127.0.0.1', () => {
  console.log('Fixture listening on http://127.0.0.1:' + port + ' (' + RELEASE_TAG + ')');
});
`
  );

  fs.writeFileSync(
    path.join(appDir, 'tests', 'app.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { sumPrices } from '../src/calc.mjs';

test('sumPrices adds two numbers correctly', () => {
  assert.equal(sumPrices(10, 5), 15);
});
`
  );
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', args, { cwd, stdio: 'ignore', windowsHide: true });
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} failed (${code})`))));
    child.on('error', reject);
  });
}

async function callStdioMcp(dataDir: string, requests: Array<Record<string, unknown>>): Promise<Array<Record<string, any>>> {
  const mcpPath = path.resolve(process.cwd(), 'server', 'dist', 'mcp', 'mcpServer.js');
  return await new Promise((resolve, reject) => {
    const child = spawn('node', [mcpPath], {
      env: { ...process.env, VIBECI_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const responses: Array<Record<string, any>> = [];
    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (l.trim()) responses.push(JSON.parse(l));
      }
      if (responses.length >= requests.length) child.stdin.end();
    });
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', () => {
      if (responses.length < requests.length) {
        reject(new Error(`MCP exited early (${responses.length}/${requests.length}). stderr: ${stderr}`));
      } else {
        resolve(responses);
      }
    });
    for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
  });
}

async function rawHostRequest(port: number, hostHeader: string, token: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/projects',
        method: 'GET',
        headers: { Host: hostHeader, 'X-VibeCI-Token': token },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-e2e-20-'));
  const dataDir = path.join(tmpRoot, 'data');
  const appDir = path.join(tmpRoot, 'fixture-app');
  createFixtureApp(appDir);

  await runGit(appDir, ['init']);
  await runGit(appDir, ['config', 'user.email', 'vibe@local.test']);
  await runGit(appDir, ['config', 'user.name', 'Vibe Tester']);
  await runGit(appDir, ['add', '.']);
  await runGit(appDir, ['commit', '-m', 'Initial fixture with intentional test bug']);

  let engine = await VibeCiEngine.create(dataDir);
  let api = await startLocalApiServer({ engine, port: 0 });

  const req = async (p: string, init?: RequestInit, extraHeaders?: Record<string, string>) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const hdrs: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-VibeCI-Token': api.token,
      ...(method !== 'GET' ? { 'X-VibeCI-CSRF': '1' } : {}),
      ...(extraHeaders ?? {}),
    };
    const res = await fetch(`${api.url}${p}`, { ...init, headers: hdrs });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, data: json, raw: text };
  };

  try {
    // TEST 1 & 2: Connect fixture project & detect framework/architecture/support matrix
    console.log('TEST 1 & 2: Connect fixture project & detect React/Express/SQLite architecture...');
    const t1 = await req('/api/projects/connect-local', {
      method: 'POST',
      body: JSON.stringify({ localPath: appDir, name: 'Vibe React+Express Fixture' }),
    });
    assert.equal(t1.status, 200);
    const projectId = t1.data.project.id as string;
    const analysis = t1.data.project.analysis;
    assert.equal(analysis.primaryStackSupported, true);
    assert.ok(analysis.frameworks.includes('React'));
    assert.ok(analysis.frameworks.includes('Express'));
    assert.ok(analysis.databases.includes('SQLite'));
    assert.equal(analysis.databaseIsolationSupport[0].strategy, 'isolated_sqlite_file');
    assert.ok(analysis.apiRoutes.some((r: any) => r.path === '/api/health'));
    assert.ok(analysis.apiRoutes.some((r: any) => r.path === '/api/broken'));
    console.log('  PASS');

    // TEST 3: Run a real build
    console.log('TEST 3: Run real build stage...');
    const t3 = await req(`/api/projects/${projectId}/pipeline/run`, {
      method: 'POST',
      body: JSON.stringify({ stageFilter: ['readiness', 'build'] }),
    });
    assert.equal(t3.status, 200);
    assert.equal(t3.data.run.status, 'passed');
    assert.ok(t3.data.run.stages.some((s: any) => s.stageType === 'build' && s.status === 'passed'));
    console.log('  PASS');

    // TEST 4 & 5 & 6: Run real tests (capture intentional failure), structured diagnostics, copyable AI repair prompt
    console.log('TEST 4, 5 & 6: Capture intentional test failure, structured diagnostics, & copyable AI repair prompt...');
    const t4 = await req(`/api/projects/${projectId}/pipeline/run`, { method: 'POST', body: '{}' });
    assert.equal(t4.data.run.status, 'failed');
    const t5 = await req(`/api/projects/${projectId}/issues`);
    const openIssues = t5.data.issues.filter((i: any) => i.status === 'open');
    const testFailureIssue = openIssues.find((i: any) => i.category === 'Test Failure');
    assert.ok(testFailureIssue, 'Expected a Test Failure diagnostic issue');
    assert.ok(testFailureIssue.observedFact.length > 0);
    assert.ok(testFailureIssue.repairPrompt.includes('React'));
    assert.ok(testFailureIssue.repairPrompt.includes('smallest safe correction'));
    assert.ok(t5.data.repairPrompt.includes('VibeCI detected'));
    console.log('  PASS');

    // TEST 7: Invoke real stdio MCP server to inspect diagnostics & propose fix
    console.log('TEST 7: Invoke real stdio MCP server (tools/list, get_error_report, propose_code_fix)...');
    const mcpRes = await callStdioMcp(dataDir, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_error_report', arguments: { projectId } } },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'propose_code_fix',
          arguments: {
            projectId,
            issueId: openIssues[0].id,
            title: 'Fix sumPrices operator in src/calc.mjs',
            explanation: 'Change subtraction back to addition so sumPrices(10, 5) returns 15.',
            filePath: 'src/calc.mjs',
            searchBlock: 'return a - b;',
            replaceBlock: 'return a + b;',
          },
        },
      },
    ]);
    assert.ok(mcpRes[1].result.tools.some((t: any) => t.name === 'get_error_report'));
    assert.ok(mcpRes[1].result.tools.some((t: any) => t.name === 'request_deployment_review'));
    const mcpReport = JSON.parse(mcpRes[2].result.content[0].text);
    assert.ok(mcpReport.openIssueCount >= 1);
    const fixProposal = JSON.parse(mcpRes[3].result.content[0].text);
    assert.equal(fixProposal.status, 'proposed');
    // File must NOT have been mutated yet!
    const calcPath = path.join(appDir, 'src', 'calc.mjs');
    assert.ok(fs.readFileSync(calcPath, 'utf8').includes('return a - b;'));
    console.log('  PASS');

    // TEST 8: Approve targeted fix, validate tests pass, verify patch backup created
    console.log('TEST 8: Approve targeted fix, validate re-test passes, & verify patch backup...');
    const t8 = await req(`/api/fixes/${fixProposal.id}/apply`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, rerunValidation: true }),
    });
    assert.equal(t8.status, 200);
    assert.equal(t8.data.validationPassed, true);
    assert.ok(t8.data.proposal.backupPath && fs.existsSync(t8.data.proposal.backupPath));
    assert.ok(fs.readFileSync(calcPath, 'utf8').includes('return a + b;'));
    await runGit(appDir, ['add', '.']);
    await runGit(appDir, ['commit', '-m', 'Apply approved fix for v1']);
    console.log('  PASS');

    // TEST 9 & 10 & 19: Start genuine preview with isolated SQLite DB, verify HTML + healthy + broken API, then stop & verify Windows PID cleanup + temp DB deletion!
    console.log('TEST 9, 10 & 19: Real Live Preview (isolated SQLite, broken endpoint detection) + Windows process & temp DB cleanup...');
    const t9 = await req(`/api/projects/${projectId}/preview/start`, { method: 'POST', body: '{}' });
    assert.equal(t9.status, 200);
    const pv = t9.data.preview;
    assert.equal(pv.running, true);
    assert.equal(pv.frontendStatus, 'up');
    assert.equal(pv.backendStatus, 'up');
    assert.equal(pv.databaseStatus, 'connected');
    assert.equal(pv.apiStatus, 'degraded', 'Broken /api/broken 500 route must be detected!');
    assert.ok(pv.backendPid > 0 && isPidAlive(pv.backendPid));
    const htmlRes = await (await fetch(pv.frontendUrl)).text();
    assert.ok(htmlRes.includes('Vibe Fixture (RELEASE_V1)'));
    const isolatedDbPath = pv.isolatedDbPath as string;
    assert.ok(fs.existsSync(isolatedDbPath));

    // Stop preview and confirm Windows process tree is terminated & temp SQLite DB deleted!
    await req(`/api/projects/${projectId}/preview/stop`, { method: 'POST', body: '{}' });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(isPidAlive(pv.backendPid), false, 'Preview child process MUST be terminated on Windows!');
    assert.equal(fs.existsSync(isolatedDbPath), false, 'Isolated temp preview SQLite file MUST be cleaned up on stop!');
    console.log('  PASS');

    // TEST 11 & 12: Deployment review & reject deployment (verify nothing deployed)
    console.log('TEST 11 & 12: Complete deployment review & reject unapproved deployment...');
    const t11 = await req(`/api/projects/${projectId}/deployment/review?version=v1.0.0`);
    assert.equal(t11.status, 200);
    assert.equal(t11.data.review.quality.buildPassed, true);
    assert.equal(t11.data.review.quality.testsPassed, true);

    const t12 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: false, version: 'v1.0.0' }),
    });
    assert.equal(t12.status, 403);
    const memBefore = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(memBefore.data.releases.length, 0);
    console.log('  PASS');

    // TEST 13: Approve & deploy V1, verify live health AND verify .env excluded from artifact!
    console.log('TEST 13: Approve & deploy V1, verify live health & .env excluded from artifact...');
    const t13 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, version: 'v1.0.0' }),
    });
    assert.equal(t13.status, 200);
    const relV1 = t13.data.release;
    assert.equal(t13.data.attempt.status, 'succeeded');
    assert.equal(fs.existsSync(path.join(relV1.artifactPath, '.env')), false, '.env MUST be excluded from deployment artifact!');
    const v1Health = (await (await fetch(`${relV1.deployUrl}/api/health`)).json()) as any;
    assert.equal(v1Health.release, 'RELEASE_V1');
    console.log('  PASS');

    // TEST 14: Deploy V2 successfully & verify V1 preserved as previousSuccessfulRelease
    console.log('TEST 14: Deploy V2 successfully & preserve V1 as previousSuccessfulRelease...');
    fs.writeFileSync(calcPath, `export function sumPrices(a, b) {\n  return a + b;\n}\nexport const RELEASE_TAG = 'RELEASE_V2';\n`);
    await runGit(appDir, ['add', '.']);
    await runGit(appDir, ['commit', '-m', 'Bump to V2']);

    const t14 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, version: 'v2.0.0' }),
    });
    assert.equal(t14.status, 200);
    const relV2 = t14.data.release;
    assert.equal(relV2.version, 'v2.0.0');
    const v2Health = (await (await fetch(`${relV2.deployUrl}/api/health`)).json()) as any;
    assert.equal(v2Health.release, 'RELEASE_V2');

    const memV2 = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(memV2.data.activeRelease.version, 'v2.0.0');
    assert.equal(memV2.data.lastSuccessfulRelease.version, 'v2.0.0');
    assert.equal(memV2.data.previousSuccessfulRelease.version, 'v1.0.0');
    console.log('  PASS');

    // TEST 15: Intentionally FAIL V3 & verify V2 REMAINS ACTIVE AND HEALTHY!
    console.log('TEST 15: Intentionally fail V3 & verify V2 stays ACTIVE and HEALTHY...');
    const serverPath = path.join(appDir, 'src', 'server.mjs');
    const goodServerCode = fs.readFileSync(serverPath, 'utf8');
    fs.writeFileSync(serverPath, `throw new Error('Intentional V3 startup crash');\n`);

    const t15 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, version: 'v3.0.0-broken' }),
    });
    assert.equal(t15.status, 200);
    assert.equal(t15.data.attempt.status, 'failed');
    assert.equal(t15.data.release, null);
    assert.equal(t15.data.activeRelease.version, 'v2.0.0', 'Failed V3 MUST NOT overwrite active release V2!');

    const memAfterV3 = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(memAfterV3.data.currentAttempt.version, 'v3.0.0-broken');
    assert.equal(memAfterV3.data.currentAttempt.status, 'failed');
    assert.equal(memAfterV3.data.activeRelease.version, 'v2.0.0');
    assert.equal(memAfterV3.data.lastSuccessfulRelease.version, 'v2.0.0');
    assert.equal(memAfterV3.data.previousSuccessfulRelease.version, 'v1.0.0');
    assert.equal(memAfterV3.data.rollbackAvailable, true);

    // PROVE V2 is literally still alive and responding RELEASE_V2 right now!
    const v2StillAlive = (await (await fetch(`${relV2.deployUrl}/api/health`)).json()) as any;
    assert.equal(v2StillAlive.release, 'RELEASE_V2', 'Active V2 process must still be serving RELEASE_V2 after failed V3!');
    fs.writeFileSync(serverPath, goodServerCode); // restore working dir
    console.log('  PASS');

    // TEST 16: Rollback to V1 & verify healthy RELEASE_V1
    console.log('TEST 16: Rollback to V1 (with DB acknowledgement gate) & verify healthy RELEASE_V1...');
    const rbBlocked = await req(`/api/projects/${projectId}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, acknowledgeDatabaseNotRolledBack: false }),
    });
    assert.equal(rbBlocked.status, 400);

    const rbOk = await req(`/api/projects/${projectId}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, acknowledgeDatabaseNotRolledBack: true }),
    });
    assert.equal(rbOk.status, 200);
    assert.equal(rbOk.data.healthVerified, true);
    assert.equal(rbOk.data.restoredRelease.version, 'v1.0.0');
    const rbHealth = (await (await fetch(`${rbOk.data.restoredRelease.deployUrl}/api/health`)).json()) as any;
    assert.equal(rbHealth.release, 'RELEASE_V1');
    console.log('  PASS');

    // TEST 17: Restart VibeCI & verify persistence + crash-recovery reconciliation
    console.log('TEST 17: Restart VibeCI engine & verify persistence + SQLite integrity...');
    await api.close();
    await engine.shutdown();

    engine = await VibeCiEngine.create(dataDir);
    assert.equal(engine.dbIntegrity, 'ok');
    api = await startLocalApiServer({ engine, port: 0 });

    const projAfter = await req('/api/projects');
    assert.equal(projAfter.data.projects.length, 1);
    const memAfterRestart = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(memAfterRestart.data.activeRelease.version, 'v1.0.0');
    assert.equal(memAfterRestart.data.releases.length, 2);
    assert.ok(memAfterRestart.data.attempts.length >= 4); // V1, V2, failed V3, rollback
    console.log('  PASS');

    // TEST 18: Verify zero secret leakage across SQLite, API, logs, and reports (OS vault outside SQLite!)
    console.log('TEST 18: Verify OS vault storage outside SQLite & zero secret leaks...');
    const fakeSecret = 'sk-proj-TOPSECRETKEY998877665544332211';
    await req('/api/ai/configs', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'openai',
        model: 'gpt-4o-mini',
        endpoint: 'https://api.openai.com/v1',
        apiKey: fakeSecret,
        allowLogs: true,
        allowCodeSnippets: false,
      }),
    });

    // Confirm raw SQLite file does NOT contain the secret!
    const rawDbBytes = fs.readFileSync(engine.repo.dbPath).toString('latin1');
    assert.ok(!rawDbBytes.includes(fakeSecret), 'Secret MUST NOT be stored in SQLite!');

    fs.writeFileSync(path.join(appDir, 'src', 'leaked.mjs'), `export const LEAK = "${fakeSecret}";\n`);
    await req(`/api/projects/${projectId}/pipeline/run`, { method: 'POST', body: '{}' });

    const [cfgR, dashR, audR, htmlR, jsonR, mdR, issR] = await Promise.all([
      req('/api/ai/configs'),
      req('/api/dashboard'),
      req('/api/audit-logs'),
      req(`/api/projects/${projectId}/report/html`),
      req(`/api/projects/${projectId}/report/json`),
      req(`/api/projects/${projectId}/report/markdown`),
      req(`/api/projects/${projectId}/issues`),
    ]);
    for (const [label, blob] of [
      ['ai/configs', cfgR.raw],
      ['dashboard', dashR.raw],
      ['audit-logs', audR.raw],
      ['html-report', htmlR.raw],
      ['json-report', jsonR.raw],
      ['md-report', mdR.raw],
      ['issues', issR.raw],
    ]) {
      assert.ok(!blob.includes(fakeSecret), `Secret leaked in ${label}!`);
    }
    assert.ok(issR.data.issues.some((i: any) => i.category === 'Exposed Secret'));
    console.log('  PASS');

    // TEST 20: Security verification (unauthenticated, missing CSRF, DNS rebinding Host rejection, unauthorized deploy)
    console.log('TEST 20: Verify unauthenticated, CSRF, DNS-rebinding Host, & unauthorized deployment rejection...');
    const unauth = await fetch(`${api.url}/api/projects`);
    assert.equal(unauth.status, 401, 'Unauthenticated request must return 401');

    const noCsrf = await fetch(`${api.url}/api/projects/${projectId}/analyse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VibeCI-Token': api.token },
    });
    assert.equal(noCsrf.status, 403, 'State-changing POST without X-VibeCI-CSRF must return 403');

    const dnsRebindStatus = await rawHostRequest(api.port, 'evil-attacker.com:4177', api.token);
    assert.equal(dnsRebindStatus, 403, 'Invalid Host header (DNS rebinding) must return 403');

    const unauthDeploy = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: false, version: 'v9.9.9' }),
    });
    assert.equal(unauthDeploy.status, 403, 'Unapproved deployment must return 403');
    console.log('  PASS');

    console.log('\n✅ ALL 20 ACCEPTANCE TESTS PASSED SUCCESSFULLY!');
  } finally {
    await api.close();
    await engine.shutdown();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup lock on Windows
    }
  }
}

main().catch((err) => {
  console.error('\n❌ E2E ACCEPTANCE TEST FAILED:', err);
  process.exit(1);
});
