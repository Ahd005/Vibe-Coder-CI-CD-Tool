import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VibeCiEngine } from '../server/dist/core/engine.js';

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-false-green-'));
  const dataDir = path.join(tempRoot, 'vibeci-data');
  const engine = await VibeCiEngine.create(dataDir);

  try {
    // 1. No test command detected -> MUST NOT return 'passed'
    console.log('FG-TEST 1: No test command detected -> NOT_CONFIGURED & passed_with_gaps (never false-green)...');
    const noTestDir = path.join(tempRoot, 'fg-no-test');
    writeFiles(noTestDir, {
      'package.json': JSON.stringify({ name: 'no-test-app', scripts: { build: 'node -e "console.log(1)"' } }),
    });
    const p1 = await engine.projects.connectLocalProject({ localPath: noTestDir, name: 'fg-no-test' });
    const r1 = await engine.pipelines.runPipeline({ projectId: p1.id });
    assert.equal(r1.status, 'passed_with_gaps', `Expected passed_with_gaps when no test script exists, got ${r1.status}`);
    assert.ok(r1.stages.some((s) => s.stageType === 'test' && s.status === 'not_configured'));
    console.log('  PASS');

    // 2. Python app without installed Python runtime -> UNAVAILABLE & never passed
    console.log('FG-TEST 2: Python app with missing Python runtime -> UNAVAILABLE/BLOCKED (never passed)...');
    const pyDir = path.join(tempRoot, 'fg-python');
    writeFiles(pyDir, {
      'requirements.txt': 'fastapi==0.115.0\npytest==8.3.0\n',
      'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    });
    const p2 = await engine.projects.connectLocalProject({ localPath: pyDir, name: 'fg-python' });
    const r2 = await engine.pipelines.runPipeline({ projectId: p2.id, toolchainOverrides: { python: false } });
    assert.notEqual(r2.status, 'passed', 'Python app without python runtime MUST NEVER report passed');
    assert.ok(r2.stages.some((s) => s.status === 'unavailable' || s.status === 'blocked'));
    console.log('  PASS');

    // 3. Go app with missing Go toolchain -> UNAVAILABLE & never passed
    console.log('FG-TEST 3: Go app with missing Go toolchain -> UNAVAILABLE/BLOCKED (never passed)...');
    const goDir = path.join(tempRoot, 'fg-go');
    writeFiles(goDir, {
      'go.mod': 'module example.com/demo\ngo 1.22\n',
      'main.go': 'package main\nfunc main(){}\n',
    });
    const p3 = await engine.projects.connectLocalProject({ localPath: goDir, name: 'fg-go' });
    const r3 = await engine.pipelines.runPipeline({ projectId: p3.id, toolchainOverrides: { go: false } });
    assert.notEqual(r3.status, 'passed', 'Go app without go toolchain MUST NEVER report passed');
    assert.ok(r3.stages.some((s) => s.status === 'unavailable' || s.status === 'blocked'));
    console.log('  PASS');

    // 4. Browser unavailable on web app -> browserTests='unavailable', QualityAgent='passed_with_gaps' (NEVER 'passed')
    console.log('FG-TEST 4: Browser unavailable on web app -> QualityAgent MUST report passed_with_gaps (never passed)...');
    const webDir = path.join(tempRoot, 'fg-web');
    writeFiles(webDir, {
      'index.html': '<!doctype html><html><body><h1>Web App</h1></body></html>',
    });
    const p4 = await engine.projects.connectLocalProject({ localPath: webDir, name: 'fg-web' });
    const qa4 = await engine.qualityAgent.runTestMyApplication({ projectId: p4.id, simulateBrowserUnavailable: true });
    assert.equal(qa4.verificationBreakdown?.browserTests, 'unavailable');
    assert.equal(qa4.status, 'passed_with_gaps', `Expected passed_with_gaps when browser unavailable, got ${qa4.status}`);
    await engine.previews.stopPreview(p4.id);
    console.log('  PASS');

    // 5 & 6. Preview blocked due to unconfigured external DB -> preview='blocked', browserTests='blocked', never passed
    console.log('FG-TEST 5 & 6: Preview blocked & database unavailable (unconfigured PostgreSQL) -> blocked, never passed...');
    const pgDir = path.join(tempRoot, 'fg-pg');
    writeFiles(pgDir, {
      'package.json': JSON.stringify({
        name: 'pg-app',
        dependencies: { express: '^4.19.0', pg: '^8.12.0' },
        scripts: { build: 'node -e "console.log(1)"', test: 'node -e "console.log(1)"', start: 'node server.js' },
      }),
      'server.js': 'console.log("pg");',
    });
    const p5 = await engine.projects.connectLocalProject({ localPath: pgDir, name: 'fg-pg' });
    const qa5 = await engine.qualityAgent.runTestMyApplication({ projectId: p5.id });
    assert.equal(qa5.verificationBreakdown?.preview, 'blocked');
    assert.equal(qa5.verificationBreakdown?.databaseTests, 'blocked');
    assert.notEqual(qa5.status, 'passed', 'Blocked preview/DB MUST NEVER report passed');
    console.log('  PASS');

    // 7. External DB credentials pointing to non-loopback/production host -> rejected!
    console.log('FG-TEST 7: Non-loopback production DB URL rejected by DatabaseIsolationManager...');
    const prodRef = engine.credentials.storeSecret('postgresql://admin:pw@prod-db.company.com:5432/production', { storageMode: 'session_only' }).ref;
    await engine.projects.updateConfiguration(p5.id, { databaseRefs: { postgresql: prodRef } });
    const p5Updated = (await engine.projects.getProject(p5.id))!;
    const evalProd = engine.previews.dbIsolation.evaluateIsolation(p5Updated, p5Updated.analysis!, false);
    assert.equal(evalProd.isolated, false);
    assert.equal(evalProd.sessions[0].status, 'blocked');
    console.log('  PASS');

    // 8 & 9. Vulnerability cache stale & empty offline scan -> NEVER reports 0 vulnerabilities or complete passed!
    console.log('FG-TEST 8 & 9: Stale vulnerability cache & empty offline dependency scan -> incomplete/unavailable (never 0 vulns)...');
    const depsDir = path.join(tempRoot, 'fg-deps');
    writeFiles(depsDir, {
      'package.json': JSON.stringify({
        name: 'deps-app',
        dependencies: { lodash: '^4.17.21' },
        scripts: { build: 'node -e "console.log(1)"', test: 'node -e "console.log(1)"' },
      }),
    });
    const p8 = await engine.projects.connectLocalProject({ localPath: depsDir, name: 'fg-deps' });

    // 9a: Empty cache in strict_offline mode -> vulnerabilityCount MUST be null (not 0!)
    const secEmpty = await engine.securityScanner.scanProject({
      projectRoot: p8.localPath,
      analysis: p8.analysis!,
      networkMode: 'strict_offline',
    });
    assert.equal(secEmpty.coverageStatus, 'incomplete');
    assert.equal(secEmpty.knownVulnerabilityCount, null, 'Unavailable offline scanner MUST NOT report 0 vulnerabilities');
    assert.notEqual(secEmpty.overallStatus, 'passed');

    // 8a: Seed stale cache (30 days old) -> MUST report stale & passed_with_gaps!
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    await engine.securityScanner.updateLocalCache('npm', [], thirtyDaysAgo);
    const secStale = await engine.securityScanner.scanProject({
      projectRoot: p8.localPath,
      analysis: p8.analysis!,
      networkMode: 'strict_offline',
    });
    assert.equal(secStale.coverageStatus, 'incomplete');
    assert.equal(secStale.overallStatus, 'passed_with_gaps');
    assert.ok(secStale.gaps.some((g) => /stale/i.test(g)));
    console.log('  PASS');

    // 10. No build script configured on TypeScript frontend -> build NOT_CONFIGURED & passed_with_gaps
    console.log('FG-TEST 10: No build script configured on TypeScript React app -> NOT_CONFIGURED & passed_with_gaps...');
    const noBuildDir = path.join(tempRoot, 'fg-no-build');
    writeFiles(noBuildDir, {
      'package.json': JSON.stringify({
        name: 'no-build-ts',
        dependencies: { react: '^18.0.0', typescript: '^5.6.0' },
        scripts: { test: 'node -e "console.log(1)"' },
      }),
      'tsconfig.json': '{}',
    });
    const p10 = await engine.projects.connectLocalProject({ localPath: noBuildDir, name: 'fg-no-build' });
    const r10 = await engine.pipelines.runPipeline({ projectId: p10.id, networkMode: 'strict_offline' });
    assert.equal(r10.status, 'passed_with_gaps');
    assert.ok(r10.stages.some((s) => s.stageType === 'build' && s.status === 'not_configured'));
    console.log('  PASS');

    // 11. Application startup fails -> preview/api failed, QualityAgent='failed'
    console.log('FG-TEST 11: Application startup crashes immediately -> QualityAgent fails honestly...');
    const crashDir = path.join(tempRoot, 'fg-crash');
    writeFiles(crashDir, {
      'package.json': JSON.stringify({
        name: 'crash-api',
        main: 'server.js',
        scripts: {
          build: 'node -e "console.log(1)"',
          test: 'node -e "console.log(1)"',
          start: 'node server.js',
        },
      }),
      'server.js': 'throw new Error("Fatal boot error");',
    });
    const p11 = await engine.projects.connectLocalProject({ localPath: crashDir, name: 'fg-crash' });
    const qa11 = await engine.qualityAgent.runTestMyApplication({ projectId: p11.id });
    assert.equal(qa11.status, 'failed', `Crashing API must fail QualityAgent, got ${qa11.status}`);
    await engine.previews.stopPreview(p11.id);
    console.log('  PASS');

    // 12. API health check returns HTTP 500 -> apiTests='failed', QualityAgent='failed'
    console.log('FG-TEST 12: API health check returns HTTP 500 -> apiTests failed & QualityAgent failed...');
    const badHealthDir = path.join(tempRoot, 'fg-500');
    writeFiles(badHealthDir, {
      'package.json': JSON.stringify({
        name: 'broken-health-api',
        main: 'server.js',
        scripts: {
          build: 'node -e "console.log(1)"',
          test: 'node -e "console.log(1)"',
          start: 'node server.js',
        },
      }),
      'server.js': `
        const http = require('node:http');
        http.createServer((req, res) => {
          res.writeHead(500, {'Content-Type':'application/json'});
          res.end(JSON.stringify({ error: 'Database offline' }));
        }).listen(Number(process.env.PORT || 4559), '127.0.0.1');
      `,
    });
    const p12 = await engine.projects.connectLocalProject({ localPath: badHealthDir, name: 'fg-500' });
    const qa12 = await engine.qualityAgent.runTestMyApplication({ projectId: p12.id });
    assert.equal(qa12.verificationBreakdown?.apiTests, 'failed');
    assert.equal(qa12.status, 'failed');
    await engine.previews.stopPreview(p12.id);
    console.log('  PASS');

    // 13 & 14. Mandatory workflow not executed (unapproved) + executed checks pass with gaps -> passed_with_gaps (never passed!)
    console.log('FG-TEST 13 & 14: Unapproved mandatory workflow & optional capability gaps -> passed_with_gaps (never full passed)...');
    const wfDir = path.join(tempRoot, 'fg-mandatory-wf');
    writeFiles(wfDir, {
      'package.json': JSON.stringify({
        name: 'wf-api',
        main: 'server.js',
        scripts: {
          build: 'node -e "console.log(1)"',
          test: 'node -e "console.log(1)"',
          start: 'node server.js',
        },
      }),
      'server.js': `
        const http = require('node:http');
        http.createServer((req, res) => {
          if (req.url === '/api/health') { res.writeHead(200); return res.end('{"status":"ok"}'); }
          res.writeHead(404); res.end('not found');
        }).listen(Number(process.env.PORT || 4560), '127.0.0.1');
      `,
    });
    const p13 = await engine.projects.connectLocalProject({ localPath: wfDir, name: 'fg-mandatory-wf' });
    await engine.workflows.saveWorkflow(p13.id, {
      domainPack: 'crm',
      name: 'Mandatory Lead Creation Check',
      description: 'Must execute before full pass.',
      preconditions: [],
      steps: [{ id: 's1', kind: 'http_request', label: 'Health', method: 'GET', path: '/api/health', expectedStatus: 200 }],
      expectedResults: ['200 OK'],
      cleanupProcedure: 'none',
      riskLevel: 'low',
      mandatory: true,
      approved: false,
      proposedByAi: true,
    });
    const qa13 = await engine.qualityAgent.runTestMyApplication({ projectId: p13.id });
    assert.equal(qa13.verificationBreakdown?.build, 'passed');
    assert.equal(qa13.verificationBreakdown?.unitTests, 'passed');
    assert.equal(qa13.verificationBreakdown?.workflows, 'blocked');
    assert.equal(qa13.status, 'passed_with_gaps', `Expected passed_with_gaps when mandatory workflow blocked, got ${qa13.status}`);
    await engine.previews.stopPreview(p13.id);
    console.log('  PASS');

    // 15. Workflow browser step unavailable -> NEVER 'passed' (must report 'unavailable'!)
    console.log('FG-TEST 15: Workflow with browser steps when browser unavailable -> unavailable (never passed)...');
    const wfBrowserDir = path.join(tempRoot, 'fg-wf-browser');
    writeFiles(wfBrowserDir, {
      'index.html': '<!doctype html><html><body><h1>Demo Portal</h1><button id="go-btn" onclick="document.getElementById(\'msg\').textContent=\'Confirmed!\'">Go</button><p id="msg">Idle</p></body></html>',
    });
    const p15 = await engine.projects.connectLocalProject({ localPath: wfBrowserDir, name: 'fg-wf-browser' });
    const pv15 = await engine.previews.startPreview(p15.id);
    const wfUnavail = await engine.workflows.saveWorkflow(p15.id, {
      domainPack: 'generic',
      name: 'Browser Navigation & Click Check',
      description: 'Must execute in Playwright.',
      preconditions: [],
      steps: [
        { id: 'b1', kind: 'browser_navigate', label: 'Open home', path: '/' },
        { id: 'b2', kind: 'browser_click', label: 'Click Go', selector: '#go-btn' },
        { id: 'b3', kind: 'browser_assert_text', label: 'Verify Confirmed!', expectedText: 'Confirmed!' },
      ],
      expectedResults: ['Confirmed! rendered'],
      cleanupProcedure: 'none',
      riskLevel: 'low',
      mandatory: true,
      approved: true,
      proposedByAi: false,
    });
    const res15Unavail = await engine.workflows.runWorkflow({
      projectId: p15.id,
      workflow: wfUnavail,
      targetBaseUrl: pv15.previewUrl!,
      simulateBrowserUnavailable: true,
    });
    assert.equal(res15Unavail.status, 'unavailable', `Skipped/unavailable browser workflow MUST NOT pass; got ${res15Unavail.status}`);

    // Real Playwright execution of the SAME browser workflow MUST genuinely pass!
    const res15Real = await engine.workflows.runWorkflow({
      projectId: p15.id,
      workflow: wfUnavail,
      targetBaseUrl: pv15.previewUrl!,
    });
    assert.equal(res15Real.status, 'passed', `Real Playwright workflow should pass; got ${res15Real.status}: ${res15Real.summary}`);
    assert.equal(res15Real.stepResults.filter((s) => s.status === 'passed').length, 3);
    console.log('  PASS');

    // 16. Missing selector in browser workflow -> MUST FAIL (never silently skipped!)
    console.log('FG-TEST 16: Missing selector in browser workflow -> failed (never silently skipped)...');
    const wfMissingSel = await engine.workflows.saveWorkflow(p15.id, {
      domainPack: 'generic',
      name: 'Missing Selector Workflow',
      description: 'Selector does not exist on page.',
      preconditions: [],
      steps: [
        { id: 'm1', kind: 'browser_navigate', label: 'Open home', path: '/' },
        { id: 'm2', kind: 'browser_click', label: 'Click Missing Element', selector: '#does-not-exist-anywhere' },
      ],
      expectedResults: [],
      cleanupProcedure: 'none',
      riskLevel: 'low',
      mandatory: false,
      approved: true,
      proposedByAi: false,
    });
    const res16 = await engine.workflows.runWorkflow({
      projectId: p15.id,
      workflow: wfMissingSel,
      targetBaseUrl: pv15.previewUrl!,
    });
    assert.equal(res16.status, 'failed', `Missing selector MUST fail workflow, got ${res16.status}`);
    assert.ok(res16.stepResults.some((s) => s.status === 'failed' && /selector not found/i.test(s.detail)));
    await engine.previews.stopPreview(p15.id);
    console.log('  PASS');

    // 17. Localhost external DB URL without Docker -> connection_configured (NOT isolation_verified / isolated_ready!)
    console.log('FG-TEST 17: Localhost external DB URL without Docker -> connection_configured, isolationVerified=false...');
    const localPgRef = engine.credentials.storeSecret('postgresql://dev:dev@127.0.0.1:5432/my_local_db', { storageMode: 'session_only' }).ref;
    await engine.projects.updateConfiguration(p5.id, { databaseRefs: { postgresql: localPgRef }, disposableTestDbConfirmed: false });
    const p5Local = (await engine.projects.getProject(p5.id))!;
    const evalLocalPg = engine.previews.dbIsolation.evaluateIsolation(p5Local, p5Local.analysis!, false);
    assert.equal(evalLocalPg.sessions[0].status, 'connection_configured', 'Loopback external DB must be connection_configured, not isolated_ready');
    assert.equal(evalLocalPg.sessions[0].isolationVerified, false, 'Loopback external DB without Docker must NOT claim isolationVerified=true');
    assert.equal(evalLocalPg.isolated, false, 'Unconfirmed loopback external DB must fail closed for write-enabled preview');
    console.log('  PASS');

    // 18. Security scanner parses pyproject.toml, pom.xml, .csproj, composer.json (NEVER false not_applicable!)
    console.log('FG-TEST 18: Security scanner parses pyproject.toml, pom.xml, *.csproj, composer.json (never false not_applicable)...');
    const pyProjDir = path.join(tempRoot, 'fg-pyproject');
    writeFiles(pyProjDir, {
      'pyproject.toml': `[project]\nname = "demo"\ndependencies = [\n  "fastapi>=0.115.0",\n  "urllib3==1.26.4",\n]\n`,
      'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    });
    const p18Py = await engine.projects.connectLocalProject({ localPath: pyProjDir, name: 'fg-pyproject' });
    const invPy = engine.securityScanner.extractDeclaredPackages(pyProjDir, 'python');
    assert.ok(invPy.packages.some((p) => p.name === 'fastapi') && invPy.packages.some((p) => p.name === 'urllib3'), 'Must extract PEP 621 pyproject.toml dependencies');
    const secPy = await engine.securityScanner.scanProject({ projectRoot: pyProjDir, analysis: p18Py.analysis!, networkMode: 'strict_offline' });
    const pyScanner = secPy.scanners.find((s) => s.ecosystem === 'python');
    assert.ok(pyScanner && pyScanner.status !== 'not_applicable', `pyproject.toml project must NOT be marked not_applicable; got ${pyScanner?.status}`);

    const multiEcoDir = path.join(tempRoot, 'fg-multi-manifests');
    writeFiles(multiEcoDir, {
      'pom.xml': '<project><dependencies><dependency><groupId>org.springframework</groupId><artifactId>spring-core</artifactId><version>6.1.0</version></dependency></dependencies></project>',
      'App.csproj': '<Project><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup></Project>',
      'composer.json': JSON.stringify({ require: { php: '^8.2', 'laravel/framework': '^11.0' } }),
    });
    assert.ok(engine.securityScanner.extractDeclaredPackages(multiEcoDir, 'java').packages.some((p) => p.name.includes('spring-core')));
    assert.ok(engine.securityScanner.extractDeclaredPackages(multiEcoDir, 'dotnet').packages.some((p) => p.name === 'Newtonsoft.Json'));
    assert.ok(engine.securityScanner.extractDeclaredPackages(multiEcoDir, 'php').packages.some((p) => p.name === 'laravel/framework'));
    console.log('  PASS');

    // 19. isolated_sandbox refuses silent host fallback when Docker absent & builds hardened --network none Docker args
    console.log('FG-TEST 19: isolated_sandbox fail-closed refusal + hardened Docker command builder & strict_offline env...');
    const sandboxArgs = engine.dockerSandbox.buildSandboxRunArgs({
      command: 'npm',
      args: ['test'],
      cwd: noTestDir,
      networkMode: 'none',
      readOnlyRoot: true,
    });
    assert.ok(sandboxArgs.dockerArgs.includes('--network') && sandboxArgs.dockerArgs.includes('none'));
    assert.ok(sandboxArgs.dockerArgs.includes('--cap-drop') && sandboxArgs.dockerArgs.includes('ALL'));
    assert.ok(sandboxArgs.dockerArgs.includes('--read-only'));
    if (!engine.processManager.sandboxAvailable) {
      await assert.rejects(
        () =>
          engine.processManager.runCommand({
            taskId: 'sandbox-refuse-test',
            command: 'node',
            args: ['-e', 'console.log(1)'],
            cwd: noTestDir,
            executionMode: 'isolated_sandbox',
          }),
        /isolated_sandbox mode requires a running Docker/i
      );
    }
    console.log('  PASS');

    console.log('\n✅ ALL 19 MANDATORY FALSE-GREEN & ISOLATION REGRESSION TESTS PASSED!');
  } finally {
    await engine.shutdown();
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ FALSE-GREEN REGRESSION TEST FAILED:', err);
    process.exit(1);
  });
