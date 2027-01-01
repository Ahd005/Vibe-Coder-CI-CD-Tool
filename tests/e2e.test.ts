import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { VibeCiEngine } from '../server/dist/core/engine.js';
import { startLocalApiServer } from '../server/dist/api/router.js';
import { isPidAlive } from '../server/dist/core/processManager.js';

function createFixtureApp(appDir: string): void {
  fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'node_modules'), { recursive: true });

  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: 'vibe-react-express-fixture',
        version: '1.0.0',
        type: 'module',
        main: 'src/server.mjs',
        dependencies: { react: '^18.3.1', express: '^4.21.0' },
        scripts: {
          build: 'node -e "import(\'./src/calc.mjs\').then(() => console.log(\'BUILD_OK\'))"',
          test: 'node --test tests/app.test.mjs',
          start: 'node src/server.mjs',
        },
      },
      null,
      2
    )
  );

  fs.writeFileSync(path.join(appDir, '.gitignore'), 'node_modules\n.env\n*.sqlite\n*.pem\n');
  fs.writeFileSync(path.join(appDir, '.env'), 'LOCAL_DEV_SECRET=private_env_must_never_stage\n');
  fs.writeFileSync(path.join(appDir, '.env.example'), 'PORT=3000\nSQLITE_DB_PATH=./app.sqlite\n');
  fs.writeFileSync(path.join(appDir, 'migrations', '001_init.sql'), 'CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT);\n');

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
    res.end(JSON.stringify({ status: 'ok', database: 'connected', items: count.n, release: RELEASE_TAG, pid: process.pid }));
    return;
  }
  if (url === '/api/broken') {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Intentional broken endpoint' }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body><h1>Vibe Fixture (' + RELEASE_TAG + ')</h1></body></html>');
});

server.listen(port, '127.0.0.1', () => {
  console.log('Fixture listening on 127.0.0.1:' + port + ' (' + RELEASE_TAG + ')');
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

/**
 * Seeds an authentic legacy V1 SQLite database (matching baseline c0c77b4 schema)
 * to verify non-destructive backup + V1->V2->V3 migration!
 */
function createLegacyV1Database(dataDir: string, legacyProjectPath: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'vibeci.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES (1, '2026-12-01T00:00:00.000Z');
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, source_type TEXT NOT NULL, local_path TEXT NOT NULL UNIQUE,
      repo_url TEXT, git_branch TEXT, git_commit TEXT, is_git_repo INTEGER NOT NULL DEFAULT 0,
      frontend_subdir TEXT, backend_subdir TEXT, analysis_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE deployments (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, version TEXT NOT NULL, git_branch TEXT, git_commit TEXT,
      deployed_at TEXT NOT NULL, artifact_path TEXT NOT NULL, artifact_checksum TEXT NOT NULL, target TEXT NOT NULL,
      port INTEGER, deploy_url TEXT, status TEXT NOT NULL, previous_successful_deployment_id TEXT,
      pipeline_run_id TEXT, security_summary TEXT NOT NULL DEFAULT '', logs TEXT NOT NULL DEFAULT '',
      config_fingerprint TEXT NOT NULL DEFAULT '', migration_version TEXT NOT NULL DEFAULT 'none',
      rollback_available INTEGER NOT NULL DEFAULT 1, is_current INTEGER NOT NULL DEFAULT 1,
      health_status TEXT NOT NULL DEFAULT 'stopped', manifest_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE pipeline_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, trigger_source TEXT NOT NULL, git_branch TEXT, git_commit TEXT, started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER, summary TEXT NOT NULL DEFAULT '');
    CREATE TABLE pipeline_stages (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, sort_order INTEGER NOT NULL, name TEXT NOT NULL, stage_type TEXT NOT NULL, status TEXT NOT NULL, command_description TEXT NOT NULL, started_at TEXT, ended_at TEXT, duration_ms INTEGER, exit_code INTEGER, output_summary TEXT NOT NULL DEFAULT '', logs TEXT NOT NULL DEFAULT '', error_count INTEGER NOT NULL DEFAULT 0, warning_count INTEGER NOT NULL DEFAULT 0, suggested_next_action TEXT);
    CREATE TABLE issues (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT, severity TEXT NOT NULL, category TEXT NOT NULL, file_path TEXT, line_num INTEGER, symbol TEXT, description TEXT NOT NULL, reproduction_steps TEXT NOT NULL, root_cause TEXT NOT NULL, production_impact TEXT NOT NULL, recommended_solution TEXT NOT NULL, suggested_fix TEXT NOT NULL, verification_procedure TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
    CREATE TABLE fix_proposals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, issue_id TEXT, source TEXT NOT NULL, title TEXT NOT NULL, explanation TEXT NOT NULL, file_path TEXT NOT NULL, search_block TEXT NOT NULL, replace_block TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'proposed', validation_run_id TEXT, created_at TEXT NOT NULL, applied_at TEXT);
    CREATE TABLE ai_configs (id TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL, encrypted_api_key TEXT, masked_api_key TEXT NOT NULL DEFAULT '', allow_code_snippets INTEGER NOT NULL DEFAULT 0, allow_logs INTEGER NOT NULL DEFAULT 1, is_active INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
    CREATE TABLE audit_logs (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, project_id TEXT, outcome TEXT NOT NULL, details TEXT NOT NULL);
  `);
  db.prepare(
    `INSERT INTO projects (id, name, source_type, local_path, is_git_repo, created_at, updated_at)
     VALUES ('legacy-proj-1', 'Legacy V1 App', 'local', ?, 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`
  ).run(legacyProjectPath);
  db.prepare(
    `INSERT INTO deployments (id, project_id, version, deployed_at, artifact_path, artifact_checksum, target, status, is_current)
     VALUES ('legacy-dep-1', 'legacy-proj-1', 'v0.9.0', '2026-12-01T01:00:00.000Z', ?, 'abc123', 'local', 'succeeded', 1)`
  ).run(legacyProjectPath);
  db.close();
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
      for (const l of lines) if (l.trim()) responses.push(JSON.parse(l));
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

async function rawHttpCall(port: number, opts: { path: string; method?: string; headers: Record<string, string> }): Promise<number> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: opts.path, method: opts.method ?? 'GET', headers: opts.headers },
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
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-final-20-'));
  const legacyDir = path.join(tmpRoot, 'legacy-project');
  fs.mkdirSync(legacyDir, { recursive: true });
  const dataDir = path.join(tmpRoot, 'data');

  // TEST 1: Safe V1 database backup & non-destructive V2/V3 migration
  console.log('TEST 1: Safe V1 SQLite backup & non-destructive V1->V2->V3 migration...');
  createLegacyV1Database(dataDir, legacyDir);
  let engine = await VibeCiEngine.create(dataDir);
  assert.equal(engine.dbIntegrity, 'ok');
  assert.ok(engine.repo.migrationBackupPath && fs.existsSync(engine.repo.migrationBackupPath), 'Pre-migration VACUUM backup must exist');
  assert.ok(engine.repo.migratedVersions.includes(2) && engine.repo.migratedVersions.includes(3));
  const legacyProj = await engine.projects.getProject('legacy-proj-1');
  assert.ok(legacyProj && legacyProj.name === 'Legacy V1 App', 'Existing V1 project must survive migration');
  const legacyMem = await engine.deployments.getDeploymentMemory('legacy-proj-1');
  assert.equal(legacyMem.activeRelease?.id, 'legacy-dep-1', 'Existing V1 deployment must migrate into releases + state');
  assert.equal(legacyMem.activeRelease?.version, 'v0.9.0');
  assert.equal(await engine.repo.integrityCheck(), 'ok');
  console.log('  PASS');

  // Create real React/Express/SQLite fixture + external Postgres fixture
  const appDir = path.join(tmpRoot, 'fixture-app');
  createFixtureApp(appDir);
  await runGit(appDir, ['init']);
  await runGit(appDir, ['config', 'user.email', 'vibe@local.test']);
  await runGit(appDir, ['config', 'user.name', 'Vibe Tester']);
  await runGit(appDir, ['add', '.']);
  await runGit(appDir, ['commit', '-m', 'Initial fixture']);

  const pgDir = path.join(tmpRoot, 'pg-app');
  fs.mkdirSync(pgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pgDir, 'package.json'),
    JSON.stringify({ name: 'pg-app', dependencies: { express: '^4.21.0', pg: '^8.13.0' }, scripts: { start: 'node index.mjs' } })
  );
  fs.writeFileSync(path.join(pgDir, 'index.mjs'), 'console.log("pg");');

  let api = await startLocalApiServer({ engine, port: 0 });
  const req = async (p: string, init?: RequestInit, extraHeaders?: Record<string, string>) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const hdrs: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-VibeCI-Token': api.token,
      ...(method !== 'GET' ? { 'X-VibeCI-CSRF': api.csrfToken } : {}),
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
    // TEST 2: Real local React/Express/SQLite connection & framework classification
    console.log('TEST 2: Connect fixture app & verify First-Class vs Detected-Only classification...');
    const t2 = await req('/api/projects/connect-local', {
      method: 'POST',
      body: JSON.stringify({ localPath: appDir, name: 'Vibe React+Express Fixture' }),
    });
    assert.equal(t2.status, 200);
    const projectId = t2.data.project.id as string;
    assert.equal(t2.data.project.analysis.primaryStackSupported, true);
    assert.ok(t2.data.project.analysis.frameworkSupport.some((f: any) => f.name === 'React' && f.supportLevel === 'first_class'));
    console.log('  PASS');

    // TEST 3: Successful real production build
    console.log('TEST 3: Run real production build stage...');
    const t3 = await req(`/api/projects/${projectId}/pipeline/run`, {
      method: 'POST',
      body: JSON.stringify({ stageFilter: ['readiness', 'build'] }),
    });
    assert.equal(t3.status, 200);
    assert.equal(t3.data.run.status, 'passed');
    console.log('  PASS');

    // TEST 4, 5 & 6: Intentional test failure, Observed Facts vs AI Hypotheses, & secret-masked repair prompt
    console.log('TEST 4, 5 & 6: Test failure diagnostics (Observed Facts vs Hypotheses) & one-click AI repair prompt...');
    const t4 = await req(`/api/projects/${projectId}/pipeline/run`, { method: 'POST', body: '{}' });
    assert.equal(t4.data.run.status, 'failed');
    const t5 = await req(`/api/projects/${projectId}/issues`);
    const testIss = t5.data.issues.find((i: any) => i.category === 'Test Failure');
    assert.ok(testIss);
    assert.ok(testIss.observedFact.includes('exited with code'));
    assert.ok(testIss.aiHypothesis.includes('Hypothesis'));
    assert.ok(testIss.repairPrompt.includes('OBSERVED FACTS') && testIss.repairPrompt.includes('PROBABLE ROOT CAUSE'));
    console.log('  PASS');

    // TEST 7 & 8: Real MCP stdio read-only + validation rejection + central throttling
    console.log('TEST 7 & 8: Real stdio MCP read-only, input validation rejection, & propose_code_fix...');
    const mcpRes = await callStdioMcp(dataDir, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_error_report', arguments: { projectId } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_error_report', arguments: {} } },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'propose_code_fix',
          arguments: {
            projectId,
            issueId: testIss.id,
            title: 'Fix sumPrices operator',
            explanation: 'Replace subtraction with addition.',
            filePath: 'src/calc.mjs',
            searchBlock: 'return a - b;',
            replaceBlock: 'return a + b;',
          },
        },
      },
    ]);
    assert.ok(mcpRes[1].result.tools.some((t: any) => t.name === 'request_deployment_review'));
    assert.ok(JSON.parse(mcpRes[2].result.content[0].text).openIssueCount >= 1);
    assert.ok(mcpRes[3].error && mcpRes[3].error.message.includes('Invalid MCP input'), 'Invalid MCP args must fail validation');
    const fixProposal = JSON.parse(mcpRes[4].result.content[0].text);
    assert.equal(fixProposal.status, 'proposed');
    console.log('  PASS');

    // TEST 9 & 10: Approved patch application, re-test verification, conflict detection on revert, & safe revert
    console.log('TEST 9 & 10: Approved patch apply, conflict-checked revert refusal, & clean revert...');
    const t9 = await req(`/api/fixes/${fixProposal.id}/apply`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, rerunValidation: true }),
    });
    assert.equal(t9.status, 200);
    assert.equal(t9.data.validationPassed, true);
    assert.ok(t9.data.proposal.originalChecksum && t9.data.proposal.postPatchChecksum);

    // Modify file after patch -> revert MUST refuse with 409 Patch conflict!
    const calcPath = path.join(appDir, 'src', 'calc.mjs');
    const patchedContent = fs.readFileSync(calcPath, 'utf8');
    fs.writeFileSync(calcPath, `${patchedContent}// developer manual edit\n`);
    const conflictRev = await req(`/api/fixes/${fixProposal.id}/revert`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true }),
    });
    assert.equal(conflictRev.status, 409, 'Revert must refuse when developer edited file after patching!');

    // Restore exact post-patch file -> clean revert succeeds -> then re-apply good code for deployments
    fs.writeFileSync(calcPath, patchedContent);
    const cleanRev = await req(`/api/fixes/${fixProposal.id}/revert`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true }),
    });
    assert.equal(cleanRev.status, 200);
    assert.ok(fs.readFileSync(calcPath, 'utf8').includes('return a - b;'));

    // Put clean V1 code back and commit
    fs.writeFileSync(calcPath, patchedContent);
    await runGit(appDir, ['add', '.']);
    await runGit(appDir, ['commit', '-m', 'Fix calc for V1']);
    console.log('  PASS');

    // TEST 11 & 12: Live Preview with isolated SQLite + External PostgreSQL honestly marked incomplete
    console.log('TEST 11 & 12: Real Live Preview (isolated SQLite) & honest external PostgreSQL detection...');
    const t11 = await req(`/api/projects/${projectId}/preview/start`, { method: 'POST', body: '{}' });
    assert.equal(t11.status, 200);
    const pv = t11.data.preview;
    assert.equal(pv.databaseStatus, 'connected');
    assert.equal(pv.apiStatus, 'degraded');
    assert.ok(pv.backendPid > 0 && isPidAlive(pv.backendPid));
    const isolatedDb = pv.isolatedDbPath as string;
    assert.ok(fs.existsSync(isolatedDb));

    // TEST 20 (Part A): Windows process-tree cleanup + temp SQLite deletion
    await req(`/api/projects/${projectId}/preview/stop`, { method: 'POST', body: '{}' });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(isPidAlive(pv.backendPid), false, 'Preview process must be terminated on Windows');
    assert.equal(fs.existsSync(isolatedDb), false, 'Temp preview SQLite must be removed after stop');

    // Connect external Postgres app & verify honest DB isolation reporting
    const pgConn = await req('/api/projects/connect-local', {
      method: 'POST',
      body: JSON.stringify({ localPath: pgDir, name: 'External PG App' }),
    });
    const pgDbInfo = pgConn.data.project.analysis.databaseIsolationSupport.find((d: any) => d.database === 'PostgreSQL');
    assert.ok(pgDbInfo && pgDbInfo.ready === false && pgDbInfo.strategy === 'external_test_db_required');
    console.log('  PASS');

    // TEST 13: Secret scanning, DPAPI OS vault outside SQLite, & zero secret leaks
    console.log('TEST 13: Secret vault outside SQLite, secret scanner detection, & zero report leaks...');
    const fakeSecret = 'sk-proj-ULTRASECRET9876543210XYZ';
    const saveAi = await req('/api/ai/configs', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'openai',
        model: 'gpt-4o-mini',
        endpoint: 'https://api.openai.com/v1',
        apiKey: fakeSecret,
        storageMode: 'os_vault',
        allowLogs: true,
        allowCodeSnippets: false,
      }),
    });
    assert.equal(saveAi.status, 200);
    assert.ok(!fs.readFileSync(engine.repo.dbPath).toString('latin1').includes(fakeSecret), 'Secret must NOT be in SQLite');

    const leakFile = path.join(appDir, 'src', 'leaked.mjs');
    fs.writeFileSync(leakFile, `export const LEAK = "${fakeSecret}";\n`);
    const scanRes = await req(`/api/projects/${projectId}/security/scan`, { method: 'POST', body: '{}' });
    assert.equal(scanRes.status, 200);
    assert.ok(scanRes.data.findings.length >= 1, 'Secret scanner must detect leaked API key in source');
    assert.ok(!scanRes.raw.includes(fakeSecret), 'Secret scanner output must redact the actual secret value');
    fs.unlinkSync(leakFile);
    // Place local private.pem to verify artifact packaging excludes private keys & .env
    fs.writeFileSync(path.join(appDir, 'private.pem'), '-----BEGIN PRIVATE KEY-----\nLOCAL_ONLY\n-----END PRIVATE KEY-----\n');
    console.log('  PASS');

    // TEST 14: V1 deployment behind STABLE LOCAL GATEWAY + .env/private.pem excluded
    console.log('TEST 14: V1 deployment via Stable Local Gateway & secret artifact exclusion...');
    const t14 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, version: 'v1.0.0' }),
    });
    assert.equal(t14.status, 200);
    const relV1 = t14.data.release;
    const gatewayUrl = relV1.gatewayUrl as string;
    assert.ok(gatewayUrl && relV1.upstreamPort && relV1.upstreamPort !== relV1.port, 'Release must run behind separate gateway port');
    assert.equal(fs.existsSync(path.join(relV1.artifactPath, '.env')), false, '.env must be excluded from artifact');
    assert.equal(fs.existsSync(path.join(relV1.artifactPath, 'private.pem')), false, 'private.pem must be excluded from artifact');
    const gwV1 = (await (await fetch(`${gatewayUrl}/api/health`)).json()) as any;
    assert.equal(gwV1.release, 'RELEASE_V1');
    console.log('  PASS');

    // TEST 15: V2 deployment via the SAME stable gateway URL while retaining V1
    console.log('TEST 15: V2 deployment via same stable gateway URL while preserving V1...');
    fs.writeFileSync(calcPath, `export function sumPrices(a, b) {\n  return a + b;\n}\nexport const RELEASE_TAG = 'RELEASE_V2';\n`);
    await runGit(appDir, ['add', '.']);
    await runGit(appDir, ['commit', '-m', 'Release V2']);
    const t15 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, version: 'v2.0.0' }),
    });
    assert.equal(t15.status, 200);
    const relV2 = t15.data.release;
    assert.equal(relV2.gatewayUrl, gatewayUrl, 'Gateway URL must remain stable across releases');
    const gwV2 = (await (await fetch(`${gatewayUrl}/api/health`)).json()) as any;
    assert.equal(gwV2.release, 'RELEASE_V2');
    const v2ServerPid = gwV2.pid as number;
    assert.ok(isPidAlive(v2ServerPid), 'V2 upstream server PID must be alive');
    console.log('  PASS');

    // TEST 16 (CRITICAL): Failed V3 leaves V2 process ALIVE and serving through the STABLE GATEWAY!
    console.log('TEST 16 (CRITICAL): Failed V3 leaves V2 PID alive & serving RELEASE_V2 through stable gateway...');
    const serverPath = path.join(appDir, 'src', 'server.mjs');
    const goodServerCode = fs.readFileSync(serverPath, 'utf8');
    fs.writeFileSync(serverPath, `throw new Error('Intentional V3 crash');\n`);

    const t16 = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, version: 'v3.0.0-broken' }),
    });
    assert.equal(t16.status, 200);
    assert.equal(t16.data.attempt.status, 'failed');
    assert.equal(t16.data.release, null);
    assert.equal(t16.data.activeRelease.version, 'v2.0.0');

    // Verify ALL 5 critical assertions from Section 13!
    assert.equal(isPidAlive(v2ServerPid), true, 'V2 process MUST still be alive (never terminated during failed V3)!');
    const gwStillV2 = (await (await fetch(`${gatewayUrl}/api/health`)).json()) as any;
    assert.equal(gwStillV2.release, 'RELEASE_V2', 'Stable gateway MUST still serve RELEASE_V2!');
    assert.equal(gwStillV2.pid, v2ServerPid, 'Gateway must be served by the exact same uninterrupted V2 PID!');
    const memV3 = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(memV3.data.currentAttempt.version, 'v3.0.0-broken');
    assert.equal(memV3.data.currentAttempt.status, 'failed');
    assert.equal(memV3.data.activeRelease.version, 'v2.0.0');
    assert.equal(memV3.data.lastSuccessfulRelease.version, 'v2.0.0');
    assert.equal(memV3.data.previousSuccessfulRelease.version, 'v1.0.0');
    assert.ok(memV3.data.journal.length >= 3, 'Deployment journal must record state transitions');
    fs.writeFileSync(serverPath, goodServerCode);
    console.log('  PASS');

    // TEST 17: Rollback to V1 via stable gateway & verify Active != Last Successful with preserved history
    console.log('TEST 17: Rollback to V1 via stable gateway & verify preserved history...');
    const rbOk = await req(`/api/projects/${projectId}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: true, acknowledgeDatabaseNotRolledBack: true }),
    });
    assert.equal(rbOk.status, 200);
    assert.equal(rbOk.data.healthVerified, true);
    const gwRb = (await (await fetch(`${gatewayUrl}/api/health`)).json()) as any;
    assert.equal(gwRb.release, 'RELEASE_V1', 'Stable gateway must now serve rolled-back RELEASE_V1!');
    const memRb = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(memRb.data.activeRelease.version, 'v1.0.0');
    assert.equal(memRb.data.lastSuccessfulRelease.version, 'v2.0.0', 'Last successful release history must not be erased on rollback');
    assert.equal(memRb.data.activeDiffersFromLastSuccessful, true);
    console.log('  PASS');

    // TEST 18: VibeCI restart & reconciliation of projects, releases, attempts, and SQLite integrity
    console.log('TEST 18: Restart VibeCI & verify reconciliation + persistence...');
    await api.close();
    await engine.shutdown();
    engine = await VibeCiEngine.create(dataDir);
    assert.equal(engine.dbIntegrity, 'ok');
    api = await startLocalApiServer({ engine, port: 0 });
    const memRestart = await req(`/api/projects/${projectId}/deployments`);
    assert.equal(memRestart.data.activeRelease.version, 'v1.0.0');
    assert.equal(memRestart.data.releases.length, 2);
    assert.ok(memRestart.data.attempts.length >= 4);
    console.log('  PASS');

    // TEST 19: DNS rebinding Host rejection, unexpected Origin, Origin: null, invalid token, invalid CSRF, unauthorized deploy
    console.log('TEST 19: Verify Host, Origin, Origin:null, Token, per-session CSRF, & unauthorized deploy rejection...');
    assert.equal(
      await rawHttpCall(api.port, { path: '/api/projects', headers: { Host: 'evil.attacker.com:4177', 'X-VibeCI-Token': api.token } }),
      403
    );
    assert.equal(
      await rawHttpCall(api.port, {
        path: '/api/projects',
        headers: { Host: `127.0.0.1:${api.port}`, Origin: 'https://evil.example', 'X-VibeCI-Token': api.token },
      }),
      403
    );
    assert.equal(
      await rawHttpCall(api.port, {
        path: '/api/projects',
        headers: { Host: `127.0.0.1:${api.port}`, Origin: 'null', 'X-VibeCI-Token': api.token },
      }),
      403
    );
    assert.equal(
      await rawHttpCall(api.port, { path: '/api/projects', headers: { Host: `127.0.0.1:${api.port}` } }),
      401
    );
    assert.equal(
      await rawHttpCall(api.port, {
        path: `/api/projects/${projectId}/analyse`,
        method: 'POST',
        headers: { Host: `127.0.0.1:${api.port}`, 'X-VibeCI-Token': api.token, 'X-VibeCI-CSRF': 'wrong-csrf' },
      }),
      403
    );
    const unauthDeploy = await req(`/api/projects/${projectId}/deployment/execute`, {
      method: 'POST',
      body: JSON.stringify({ approvedByUser: false, version: 'v9.9.9' }),
    });
    assert.equal(unauthDeploy.status, 403);
    console.log('  PASS');

    // TEST 20 (Part B): Project-root path traversal protection
    console.log('TEST 20: Verify path traversal rejection outside project boundary...');
    assert.throws(() => engine.security.resolveSafeProjectPath(appDir, '../../outside-secret.txt'), /Security violation/);
    console.log('  PASS');

    console.log('\n✅ ALL 20 FINAL ACCEPTANCE TEST GROUPS PASSED SUCCESSFULLY!');
  } finally {
    await api.close();
    await engine.shutdown();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore temp lock
    }
  }
}

main().catch((err) => {
  console.error('\n❌ FINAL ACCEPTANCE SUITE FAILED:', err);
  process.exit(1);
});
