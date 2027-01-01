import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { VibeCiEngine } from '../server/src/core/engine.js';
import { startLocalApiServer } from '../server/src/api/router.js';

/**
 * Creates a real, runnable full-stack Node.js + SQLite + HTML sample application
 * in a temporary folder initialized as a Git repository.
 */
function createSampleVibeApp(appDir: string): void {
  fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'migrations'), { recursive: true });

  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: 'sample-vibe-app',
        version: '1.0.0',
        type: 'module',
        main: 'src/server.mjs',
        scripts: {
          build: 'node -e "import(\'./src/math.mjs\').then(() => console.log(\'BUILD_OK\'))"',
          test: 'node --test tests/app.test.mjs',
          start: 'node src/server.mjs',
        },
      },
      null,
      2
    )
  );

  fs.writeFileSync(path.join(appDir, '.gitignore'), 'node_modules\n.env\n*.sqlite\n');
  fs.writeFileSync(path.join(appDir, '.env.example'), 'PORT=3000\nSQLITE_DB_PATH=./app.sqlite\n');
  fs.writeFileSync(
    path.join(appDir, 'migrations', '001_init.sql'),
    'CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL);\n'
  );

  fs.writeFileSync(
    path.join(appDir, 'src', 'math.mjs'),
    `export function add(a, b) {\n  return a + b;\n}\nexport const APP_RELEASE_LABEL = 'RELEASE_V1';\n`
  );

  fs.writeFileSync(
    path.join(appDir, 'src', 'server.mjs'),
    `import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { APP_RELEASE_LABEL } from './math.mjs';

const port = Number(process.env.PORT || 3000);
const dbPath = process.env.SQLITE_DB_PATH || './local-dev.sqlite';
const db = new DatabaseSync(dbPath);
db.exec('CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)');
const countRow = db.prepare('SELECT COUNT(*) as c FROM tasks').get();
if (countRow.c === 0) {
  db.prepare('INSERT INTO tasks (title) VALUES (?)').run('Seeded isolated task');
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/api/health') {
    const check = db.prepare('SELECT COUNT(*) as c FROM tasks').get();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', database: 'connected', taskCount: check.c, release: APP_RELEASE_LABEL, dbPath }));
    return;
  }
  if (url === '/api/tasks') {
    const rows = db.prepare('SELECT * FROM tasks').all();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tasks: rows, release: APP_RELEASE_LABEL }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body><h1>Sample Vibe App (' + APP_RELEASE_LABEL + ')</h1></body></html>');
});

server.listen(port, '127.0.0.1', () => {
  console.log('Sample app listening on http://127.0.0.1:' + port + ' using DB ' + dbPath);
});
`
  );

  fs.mkdirSync(path.join(appDir, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(appDir, 'tests', 'app.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/math.mjs';

test('add() returns correct sum', () => {
  assert.equal(add(2, 3), 5);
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
      if (responses.length >= requests.length) {
        child.stdin.end();
      }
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
    for (const r of requests) {
      child.stdin.write(`${JSON.stringify(r)}\n`);
    }
  });
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-e2e-'));
  const dataDir = path.join(tmpRoot, 'data');
  const appDir = path.join(tmpRoot, 'sample-app');
  createSampleVibeApp(appDir);

  await runGit(appDir, ['init']);
  await runGit(appDir, ['config', 'user.email', 'vibe@local.test']);
  await runGit(appDir, ['config', 'user.name', 'Vibe Tester']);
  await runGit(appDir, ['add', '.']);
  await runGit(appDir, ['commit', '-m', 'Initial working app v1']);

  let engine = new VibeCiEngine(dataDir);
  let api = await startLocalApiServer({ engine, port: 0 });
  const headers = { 'Content-Type': 'application/json', 'X-VibeCI-Token': api.token };

  const req = async (p: string, init?: RequestInit) => {
    const res = await fetch(`${api.url}${p}`, { ...init, headers: { ...headers, ...(init?.headers ?? {}) } });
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
    // TEST 1: Connect a real local project & detect framework/structure
    console.log('TEST 1: Connect local project & detect stack...');
    const t1 = await req('/api/projects/connect-local', {
      method: 'POST',
      body: JSON.stringify({ localPath: appDir, name: 'Sample Vibe App' }),
    });
    assert.equal(t1.status, 200);
    const projectId = t1.data.project.id as string;
    assert.equal(t1.data.project.isGitRepo, true);
    assert.ok(t1.data.project.analysis.frameworks.includes('Node.js'));
    assert.ok(t1.data.project.analysis.databases.includes('SQLite'));
    assert.ok(t1.data.project.analysis.apiRoutes.some((r: any) => r.path === '/api/health'));
    console.log('  PASS');

    // TEST 2: Run real build & test pipeline
    console.log('TEST 2: Run real build & test pipeline...');
    const t2 = await req(`/api/projects/${projectId}/pipeline/run`, { method: 'POST', body: '{}' });
    assert.equal(t2.status, 200);
    assert.equal(t2.data.run.status, 'passed');
    assert.ok(t2.data.run.stages.some((s: any) => s.stageType === 'build' && s.status === 'passed'));
    assert.ok(t2.data.run.stages.some((s: any) => s.stageType === 'test' && s.status === 'passed'));
    console.log('  PASS');

    // TEST 3: Start real frontend & backend locally connected to an isolated test DB
    console.log('TEST 3: Start Live Preview with isolated test SQLite DB...');
    const t3 = await req(`/api/projects/${projectId}/preview/start`, { method: 'POST' });
    assert.equal(t3.status, 200);
    assert.equal(t3.data.preview.running, true);
    assert.equal(t3.data.preview.frontendStatus, 'up');
    assert.equal(t3.data.preview.backendStatus, 'up');
    assert.equal(t3.data.preview.databaseStatus, 'connected');
    assert.ok(fs.existsSync(t3.data.preview.isolatedDbPath), 'Isolated SQLite file must exist');
    assert.ok(!t3.data.preview.isolatedDbPath.startsWith(appDir), 'Preview DB must be isolated outside project dir');
    await req(`/api/projects/${projectId}/preview/stop`, { method: 'POST' });
    console.log('  PASS');

    // TEST 4: Introduce an intentional bug and verify accurate diagnostic report
    console.log('TEST 4: Inject intentional bug & verify diagnostic report...');
    const mathPath = path.join(appDir, 'src', 'math.mjs');
    fs.writeFileSync(mathPath, `export function add(a, b) {\n  return a - b;\n}\nexport const APP_RELEASE_LABEL = 'RELEASE_V1';\n`);
    const t4Run = await req(`/api/projects/${projectId}/pipeline/run`, { method: 'POST', body: '{}' });
    assert.equal(t4Run.data.run.status, 'failed');
    const t4Issues = await req(`/api/projects/${projectId}/issues`);
    const openIssues = t4Issues.data.issues.filter((i: any) => i.status === 'open');
    assert.ok(openIssues.length >= 1, 'Expected at least 1 diagnostic issue for failing test');
    assert.equal(openIssues[0].category, 'Test Failure');
    console.log('  PASS');

    // TEST 5: Communicate with real stdio MCP server to get error report & propose fix
    console.log('TEST 5: Query error report & propose fix via real stdio MCP server...');
    const mcpRes = await callStdioMcp(dataDir, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_error_report', arguments: { projectId } } },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'propose_code_fix',
          arguments: {
            projectId,
            issueId: openIssues[0].id,
            title: 'Fix addition operator in src/math.mjs',
            explanation: 'Change subtraction back to addition so add(2, 3) returns 5.',
            filePath: 'src/math.mjs',
            searchBlock: 'return a - b;',
            replaceBlock: 'return a + b;',
          },
        },
      },
    ]);
    const errReportPayload = JSON.parse(mcpRes[1].result.content[0].text);
    assert.ok(errReportPayload.openIssueCount >= 1);
    const fixProposal = JSON.parse(mcpRes[2].result.content[0].text);
    assert.equal(fixProposal.status, 'proposed');
    // Verify file was NOT mutated without developer approval!
    assert.ok(fs.readFileSync(mathPath, 'utf8').includes('return a - b;'), 'MCP propose_code_fix must not auto-mutate file');
    console.log('  PASS');

    // TEST 6: Apply approved fix and rerun tests
    console.log('TEST 6: Enforce approval gate & apply approved fix + rerun tests...');
    const deniedFix = await req(`/api/fixes/${fixProposal.id}/apply`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: false }),
    });
    assert.equal(deniedFix.status, 403, 'Unapproved fix apply must be blocked');
    const appliedFix = await req(`/api/fixes/${fixProposal.id}/apply`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, rerunValidation: true }),
    });
    assert.equal(appliedFix.status, 200);
    assert.equal(appliedFix.data.validationPassed, true);
    assert.ok(fs.readFileSync(mathPath, 'utf8').includes('return a + b;'));
    console.log('  PASS');

    // TEST 7 & 8: Deployment preview & mandatory approval gate
    console.log('TEST 7 & 8: Deployment review screen & mandatory approval gate...');
    const t7 = await req(`/api/projects/${projectId}/deployment/review?version=v1.0.0`);
    assert.equal(t7.status, 200);
    assert.equal(t7.data.review.quality.buildPassed, true);
    assert.equal(t7.data.review.quality.testsPassed, true);
    assert.equal(t7.data.review.quality.productionReadiness, 'ready');

    const t8Denied = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: false, version: 'v1.0.0' }),
    });
    assert.equal(t8Denied.status, 403, 'Deployment without approval must be denied');
    console.log('  PASS');

    // TEST 9: Complete real local deployment v1 and verify live endpoint + metadata
    console.log('TEST 9: Complete real local deployment v1.0.0...');
    const t9 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, version: 'v1.0.0' }),
    });
    assert.equal(t9.status, 200);
    const depV1 = t9.data.deployment;
    assert.equal(depV1.status, 'succeeded');
    assert.equal(depV1.healthStatus, 'healthy');
    const v1HealthRes = await (await fetch(`${depV1.deployUrl}/api/health`)).json() as any;
    assert.equal(v1HealthRes.release, 'RELEASE_V1');
    console.log('  PASS');

    // TEST 10: Modify app to RELEASE_V2, deploy v2.0.0, verify memory tracks BOTH current & previous successful
    console.log('TEST 10: Deploy v2.0.0 & verify deployment memory (current + previous successful)...');
    fs.writeFileSync(mathPath, `export function add(a, b) {\n  return a + b;\n}\nexport const APP_RELEASE_LABEL = 'RELEASE_V2';\n`);
    await runGit(appDir, ['add', '.']);
    await runGit(appDir, ['commit', '-m', 'Update release label to v2']);
    const t10 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, version: 'v2.0.0' }),
    });
    assert.equal(t10.status, 200);
    const depV2 = t10.data.deployment;
    assert.equal(depV2.status, 'succeeded');
    assert.equal(depV2.previousSuccessfulDeploymentId, depV1.id);
    const v2HealthRes = await (await fetch(`${depV2.deployUrl}/api/health`)).json() as any;
    assert.equal(v2HealthRes.release, 'RELEASE_V2');

    const mem = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(mem.data.currentDeployment.version, 'v2.0.0');
    assert.equal(mem.data.lastSuccessfulDeployment.version, 'v1.0.0');
    console.log('  PASS');

    // TEST 11: Roll back to v1.0.0 artifact and verify running health serves RELEASE_V1
    console.log('TEST 11: Roll back to v1.0.0 artifact & verify live health...');
    const rbBlocked = await req(`/api/projects/${projectId}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, acknowledgeDatabaseNotRolledBack: false }),
    });
    assert.equal(rbBlocked.status, 400, 'Rollback without DB separation acknowledgement must fail');

    const rbOk = await req(`/api/projects/${projectId}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, acknowledgeDatabaseNotRolledBack: true }),
    });
    assert.equal(rbOk.status, 200);
    assert.equal(rbOk.data.healthVerified, true);
    assert.equal(rbOk.data.restoredDeployment.version, 'v1.0.0');
    const rbHealthRes = await (await fetch(`${rbOk.data.restoredDeployment.deployUrl}/api/health`)).json() as any;
    assert.equal(rbHealthRes.release, 'RELEASE_V1', 'Rolled back deployment must actually serve RELEASE_V1');
    console.log('  PASS');

    // TEST 12: Restart VibeCI server & verify SQLite persistence of projects and deployment history
    console.log('TEST 12: Restart VibeCI engine & verify persistence...');
    await api.close();
    await engine.shutdown();

    engine = new VibeCiEngine(dataDir);
    api = await startLocalApiServer({ engine, port: 0 });
    headers['X-VibeCI-Token'] = api.token;

    const projAfter = await req('/api/projects');
    assert.equal(projAfter.data.projects.length, 1);
    const histAfter = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(histAfter.data.history.length, 2, 'Deployment history must persist across restarts');
    assert.equal(histAfter.data.currentDeployment.version, 'v1.0.0');
    console.log('  PASS');

    // TEST 13: Verify sensitive credentials NEVER appear in logs, reports, API, or dashboard views
    console.log('TEST 13: Verify secret masking in AI config, pipeline logs, audit logs, and reports...');
    const fakeSecret = 'sk-proj-SUPERSECRETKEY9876543210ABCDEF';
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

    // Also place a secret in a file to verify secret scanner detects & redacts it everywhere
    fs.writeFileSync(path.join(appDir, 'src', 'leaked.mjs'), `export const KEY = "${fakeSecret}";\n`);
    await req(`/api/projects/${projectId}/pipeline/run`, { method: 'POST', body: '{}' });

    const [cfgResp, dashResp, auditResp, htmlRep, jsonRep, mdRep, issResp] = await Promise.all([
      req('/api/ai/configs'),
      req('/api/dashboard'),
      req('/api/audit-logs'),
      req(`/api/projects/${projectId}/report/html`),
      req(`/api/projects/${projectId}/report/json`),
      req(`/api/projects/${projectId}/report/markdown`),
      req(`/api/projects/${projectId}/issues`),
    ]);

    for (const [label, blob] of [
      ['ai/configs', cfgResp.raw],
      ['dashboard', dashResp.raw],
      ['audit-logs', auditResp.raw],
      ['html-report', htmlRep.raw],
      ['json-report', jsonRep.raw],
      ['md-report', mdRep.raw],
      ['issues', issResp.raw],
    ]) {
      assert.ok(!blob.includes(fakeSecret), `Secret leaked in ${label}!`);
    }
    assert.ok(
      issResp.data.issues.some((i: any) => i.category === 'Exposed Secret'),
      'Security scan must flag the exposed secret'
    );
    console.log('  PASS');

    console.log('\n✅ ALL 13 ACCEPTANCE TESTS PASSED SUCCESSFULLY!');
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
  console.error('\n❌ E2E TEST FAILED:', err);
  process.exit(1);
});
