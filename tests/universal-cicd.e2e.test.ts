import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VibeCiEngine } from '../server/dist/core/engine.js';
import { handleMcpToolCall } from '../server/dist/mcp/mcpServer.js';

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-universal-'));
  const dataDir = path.join(tempRoot, 'vibeci-data');
  const engine = await VibeCiEngine.create(dataDir);

  try {
    // =========================================================================
    // PHASE 13: 20 INDEPENDENT APPLICATION ARCHETYPE FIXTURES
    // =========================================================================
    console.log('UNI-TEST 1: Creating & verifying all 20 independent application fixtures (discovery, ApplicationProfile, DAG planning)...');

    const fixtures: Array<{
      slug: string;
      files: Record<string, string>;
      expectedArch: string;
      expectedDomain?: string;
      expectedLangs?: string[];
      expectedDbs?: string[];
      minComponents?: number;
    }> = [
      {
        slug: '01-static-website',
        files: {
          'index.html': '<!doctype html><html><head><title>Portfolio Static</title></head><body><h1>Hello Static World</h1><a href="/about.html">About</a></body></html>',
          'about.html': '<!doctype html><html><body><h1>About Us</h1></body></html>',
        },
        expectedArch: 'static_website',
        expectedLangs: ['HTML'],
      },
      {
        slug: '02-react-frontend',
        files: {
          'package.json': JSON.stringify({ name: 'react-spa', dependencies: { react: '^18.0.0', vite: '^5.0.0' }, scripts: { build: 'echo build', test: 'echo test', dev: 'echo dev' } }),
          'src/App.jsx': 'export default function App() { return <h1>SPA</h1>; }',
        },
        expectedArch: 'frontend_spa',
      },
      {
        slug: '03-vue-frontend',
        files: {
          'package.json': JSON.stringify({ name: 'vue-app', dependencies: { vue: '^3.4.0', vite: '^5.0.0' }, scripts: { build: 'echo ok', test: 'echo ok' } }),
          'src/main.js': 'console.log("vue");',
        },
        expectedArch: 'frontend_spa',
      },
      {
        slug: '04-nextjs-app',
        files: {
          'package.json': JSON.stringify({ name: 'next-app', dependencies: { next: '^15.0.0', react: '^19.0.0' }, scripts: { build: 'echo ok', test: 'echo ok', start: 'echo ok' } }),
        },
        expectedArch: 'fullstack_monolith',
      },
      {
        slug: '05-node-rest-api',
        files: {
          'package.json': JSON.stringify({
            name: 'node-rest-api',
            main: 'server.js',
            scripts: {
              build: 'node -e "console.log(\'api build ok\')"',
              test: 'node -e "console.log(\'api tests ok\')"',
              start: 'node server.js',
            },
          }),
          'openapi.json': JSON.stringify({ openapi: '3.0.0', paths: { '/api/health': { get: {} }, '/api/items': { get: {} } } }),
          'server.js': `
            const http = require('node:http');
            const server = http.createServer((req, res) => {
              if (req.url === '/api/health') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ status: 'ok' })); }
              if (req.url === '/api/items') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ items: [1,2,3] })); }
              res.writeHead(404, {'Content-Type':'application/json'}); res.end(JSON.stringify({ error: 'Not found' }));
            });
            server.listen(Number(process.env.PORT || 4555), '127.0.0.1', () => console.log('API ready'));
          `,
        },
        expectedArch: 'backend_api',
      },
      {
        slug: '06-python-fastapi',
        files: {
          'requirements.txt': 'fastapi==0.115.0\nuvicorn==0.30.0\npytest==8.3.0\npsycopg[binary]==3.2.0\n',
          'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/api/health")\ndef health(): return {"status": "ok"}\n',
          'tests/test_main.py': 'def test_ok(): assert True\n',
        },
        expectedArch: 'backend_api',
        expectedLangs: ['Python'],
        expectedDbs: ['PostgreSQL'],
      },
      {
        slug: '07-python-django',
        files: {
          'requirements.txt': 'Django==5.1.0\n',
          'manage.py': 'print("django manage")',
        },
        expectedArch: 'fullstack_monolith',
        expectedLangs: ['Python'],
      },
      {
        slug: '08-go-rest-api',
        files: {
          'go.mod': 'module example.com/ordersvc\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.10.0\n',
          'main.go': 'package main\nimport "net/http"\nfunc main() { http.ListenAndServe(":8080", nil) }\n',
        },
        expectedArch: 'backend_api',
        expectedLangs: ['Go'],
      },
      {
        slug: '09-rust-cli',
        files: {
          'Cargo.toml': '[package]\nname = "rust-tool"\nversion = "0.1.0"\nedition = "2021"\n',
          'src/main.rs': 'fn main() { println!("hello cli"); }\n',
        },
        expectedArch: 'cli',
        expectedLangs: ['Rust'],
      },
      {
        slug: '10-fullstack-crm',
        files: {
          'web/package.json': JSON.stringify({ name: 'crm-web', dependencies: { react: '^18.0.0', vite: '^5.0.0' }, scripts: { build: 'echo ok', test: 'echo ok' } }),
          'api/package.json': JSON.stringify({ name: 'crm-api', dependencies: { express: '^4.19.0' }, scripts: { test: 'echo ok', start: 'node index.js' } }),
          'api/index.js': 'const app = { get(){}, post(){} }; app.get("/api/leads", () => {}); // lead pipeline_stage deal account_manager crm',
        },
        expectedArch: 'fullstack_monolith',
        expectedDomain: 'crm',
        minComponents: 2,
      },
      {
        slug: '11-booking-app',
        files: {
          'package.json': JSON.stringify({
            name: 'booking-app',
            main: 'server.js',
            scripts: {
              build: 'node -e "console.log(\'booking build ok\')"',
              test: 'node -e "console.log(\'booking tests ok\')"',
              start: 'node server.js',
            },
          }),
          'server.js': `
            const http = require('node:http');
            const booked = new Set();
            // reservation appointment time_slot availability booking bookings
            const server = http.createServer(async (req, res) => {
              const chunks = [];
              for await (const c of req) chunks.push(c);
              const body = Buffer.concat(chunks).toString('utf8');
              if (req.url === '/api/health') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ status: 'ok' })); }
              if (req.url === '/api/availability') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ slots: ['2027-02-01T10:00:00Z'] })); }
              if (req.url === '/api/bookings' && req.method === 'POST') {
                const { slot } = JSON.parse(body || '{}');
                if (booked.has(slot)) { res.writeHead(409, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ error: 'Slot already reserved' })); }
                booked.add(slot);
                res.writeHead(201, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ reserved: slot }));
              }
              res.writeHead(404); res.end('not found');
            });
            server.listen(Number(process.env.PORT || 4556), '127.0.0.1');
          `,
        },
        expectedArch: 'backend_api',
        expectedDomain: 'booking',
      },
      {
        slug: '12-school-education',
        files: {
          'package.json': JSON.stringify({ name: 'school-lms', dependencies: { express: '^4.19.0' }, scripts: { test: 'echo ok' } }),
          'index.js': 'const app = { get(){} }; app.get("/api/courses", () => {}); // course enrollment student curriculum gradebook classroom',
        },
        expectedArch: 'backend_api',
        expectedDomain: 'education',
      },
      {
        slug: '13-inventory-app',
        files: {
          'package.json': JSON.stringify({ name: 'inventory-svc', dependencies: { fastify: '^4.0.0' }, scripts: { test: 'echo ok' } }),
          'index.js': '// warehouse stock_level stock_movement reorder_point inventory sku_stock',
        },
        expectedArch: 'backend_api',
        expectedDomain: 'inventory',
      },
      {
        slug: '14-saas-multitenant',
        files: {
          'package.json': JSON.stringify({ name: 'saas-platform', dependencies: { next: '^15.0.0', react: '^19.0.0' }, scripts: { build: 'echo ok', test: 'echo ok' } }),
          'src/tenant.ts': 'export const check = "tenant_id organization workspace_id subscription billing_plan rbac";',
        },
        expectedArch: 'fullstack_monolith',
        expectedDomain: 'saas',
      },
      {
        slug: '15-background-worker',
        files: {
          'package.json': JSON.stringify({ name: 'email-worker', dependencies: { bullmq: '^5.0.0', ioredis: '^5.0.0' }, scripts: { test: 'echo ok', worker: 'node worker.js' } }),
          'worker.js': 'console.log("worker ready");',
        },
        expectedArch: 'background_worker',
        expectedDbs: ['Redis'],
      },
      {
        slug: '16-scheduled-worker',
        files: {
          'package.json': JSON.stringify({ name: 'nightly-cron', dependencies: { 'node-cron': '^3.0.0' }, scripts: { test: 'echo ok', start: 'node cron.js' } }),
          'cron.js': 'console.log("cron");',
        },
        expectedArch: 'scheduled_job',
      },
      {
        slug: '17-multi-database-app',
        files: {
          'package.json': JSON.stringify({
            name: 'multi-db-app',
            dependencies: { express: '^4.19.0', pg: '^8.12.0', ioredis: '^5.4.0', mongodb: '^6.8.0' },
            scripts: { start: 'node server.js', test: 'echo ok' },
          }),
          'server.js': 'console.log("multi db");',
        },
        expectedArch: 'backend_api',
        expectedDbs: ['PostgreSQL', 'Redis', 'MongoDB'],
      },
      {
        slug: '18-microservices-system',
        files: {
          'docker-compose.yml': 'services:\n  auth:\n    build: ./auth-svc\n  billing:\n    build: ./billing-svc\n',
          'auth-svc/package.json': JSON.stringify({ name: 'auth-svc', dependencies: { express: '^4.19.0' }, scripts: { test: 'echo ok' } }),
          'billing-svc/package.json': JSON.stringify({ name: 'billing-svc', dependencies: { fastify: '^4.0.0' }, scripts: { test: 'echo ok' } }),
        },
        expectedArch: 'microservices',
        minComponents: 2,
      },
      {
        slug: '19-monorepo-mixed',
        files: {
          'frontend/package.json': JSON.stringify({ name: 'mono-fe', dependencies: { react: '^18.0.0', vite: '^5.0.0' }, scripts: { build: 'echo ok', test: 'echo ok' } }),
          'backend/requirements.txt': 'fastapi==0.115.0\npytest==8.3.0\n',
          'backend/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
          'worker/go.mod': 'module example.com/worker\ngo 1.22\n',
        },
        expectedArch: 'fullstack_monolith',
        minComponents: 3,
      },
      {
        slug: '20-ecommerce-app',
        files: {
          'package.json': JSON.stringify({ name: 'shop-app', dependencies: { react: '^18.0.0', express: '^4.19.0' }, scripts: { build: 'echo ok', test: 'echo ok' } }),
          'src/store.js': '// storefront cart checkout product_id orders sku catalog',
        },
        expectedArch: 'fullstack_monolith',
        expectedDomain: 'ecommerce',
      },
    ];

    const connectedBySlug = new Map<string, string>();
    for (const fx of fixtures) {
      const dir = path.join(tempRoot, fx.slug);
      writeFiles(dir, fx.files);
      const proj = await engine.projects.connectLocalProject({ localPath: dir, name: fx.slug });
      connectedBySlug.set(fx.slug, proj.id);

      const profile = proj.analysis?.profile;
      assert.ok(profile, `Expected ApplicationProfile for ${fx.slug}`);
      assert.equal(profile.architecture.primary, fx.expectedArch, `${fx.slug}: expected arch ${fx.expectedArch}, got ${profile.architecture.primary}`);
      if (fx.expectedDomain) {
        assert.equal(profile.businessDomain.primary, fx.expectedDomain, `${fx.slug}: expected domain ${fx.expectedDomain}, got ${profile.businessDomain.primary}`);
      }
      if (fx.expectedLangs) {
        for (const l of fx.expectedLangs) {
          assert.ok(profile.languages.includes(l), `${fx.slug}: expected language ${l}`);
        }
      }
      if (fx.expectedDbs) {
        for (const d of fx.expectedDbs) {
          assert.ok(proj.analysis!.databases.includes(d), `${fx.slug}: expected DB ${d}`);
        }
      }
      if (fx.minComponents) {
        assert.ok(profile.components.length >= fx.minComponents, `${fx.slug}: expected >= ${fx.minComponents} components`);
      }

      // Verify DAG PipelinePlanner produces valid plan for every archetype
      const plan = engine.pipelines.planner.plan({
        project: proj,
        analysis: proj.analysis!,
        networkMode: 'local',
        sandboxAvailable: false,
      });
      assert.ok(plan.stages.length >= 2, `${fx.slug}: expected planned stages`);
    }
    console.log('  PASS (all 20 archetypes discovered, classified, and DAG-planned cleanly)');

    // =========================================================================
    // UNI-TEST 2: Real Static Website Preview + Browser Testing + Zero Build/Unit False-Fail
    // =========================================================================
    console.log('UNI-TEST 2: Static website full check (built-in static preview + real browser + build/unit NOT_APPLICABLE)...');
    const staticId = connectedBySlug.get('01-static-website')!;
    const staticQa = await engine.qualityAgent.runTestMyApplication({ projectId: staticId });
    assert.equal(staticQa.status, 'passed', `Static site should pass cleanly; got ${staticQa.status}: ${staticQa.plainLanguageSummary}`);
    assert.equal(staticQa.verificationBreakdown?.build, 'not_applicable');
    assert.equal(staticQa.verificationBreakdown?.unitTests, 'not_applicable');
    assert.equal(staticQa.verificationBreakdown?.preview, 'passed');
    assert.equal(staticQa.verificationBreakdown?.browserTests, 'passed');
    assert.equal(staticQa.verificationBreakdown?.databaseTests, 'not_applicable');
    await engine.previews.stopPreview(staticId);
    console.log('  PASS');

    // =========================================================================
    // UNI-TEST 3: Node REST API-only project (browserTests=not_applicable, OpenAPI/API checks PASS)
    // =========================================================================
    console.log('UNI-TEST 3: API-only Node REST service (browserTests=not_applicable, API + OpenAPI contract PASS)...');
    const apiId = connectedBySlug.get('05-node-rest-api')!;
    const apiQa = await engine.qualityAgent.runTestMyApplication({ projectId: apiId });
    assert.equal(apiQa.status, 'passed', `API-only app should pass cleanly; got ${apiQa.status}: ${apiQa.plainLanguageSummary}`);
    assert.equal(apiQa.verificationBreakdown?.browserTests, 'not_applicable');
    assert.equal(apiQa.verificationBreakdown?.apiTests, 'passed');
    assert.equal(apiQa.verificationBreakdown?.databaseTests, 'not_applicable');
    await engine.previews.stopPreview(apiId);
    console.log('  PASS');

    // =========================================================================
    // UNI-TEST 4: Optional Booking Domain Pack (double-booking 409 conflict prevention!)
    // =========================================================================
    console.log('UNI-TEST 4: Optional Booking Domain Pack (approval gate + real 201 reserve & 409 conflict rejection)...');
    const bookingId = connectedBySlug.get('11-booking-app')!;
    const installed = await engine.workflows.installDomainPack(bookingId, 'booking', false);
    assert.equal(installed.length, 1);
    assert.equal(installed[0].approved, false, 'Domain pack workflow should start unapproved');

    // Running unapproved workflow must be blocked!
    const blockedWf = await engine.workflows.runWorkflow({
      projectId: bookingId,
      workflow: installed[0],
      targetBaseUrl: 'http://127.0.0.1:1',
    });
    assert.equal(blockedWf.status, 'blocked');

    // Approve and execute against live isolated preview of Booking App
    await engine.workflows.approveWorkflow(bookingId, installed[0].id, true);
    const bookingQa = await engine.qualityAgent.runTestMyApplication({ projectId: bookingId });
    assert.equal(bookingQa.status, 'passed', `Booking app with approved pack should pass: ${bookingQa.plainLanguageSummary}`);
    assert.equal(bookingQa.verificationBreakdown?.workflows, 'passed');
    assert.ok(bookingQa.workflowResults && bookingQa.workflowResults[0].status === 'passed');
    await engine.previews.stopPreview(bookingId);
    console.log('  PASS');

    // =========================================================================
    // UNI-TEST 5: Honest Multi-Database Isolation (PostgreSQL + Redis + MongoDB)
    // =========================================================================
    console.log('UNI-TEST 5: Multi-database isolation (honest connection_configured vs Docker isolation_verified)...');
    const multiDbId = connectedBySlug.get('17-multi-database-app')!;
    const multiProj0 = (await engine.projects.getProject(multiDbId))!;
    const eval0 = engine.previews.dbIsolation.evaluateIsolation(multiProj0, multiProj0.analysis!, false);
    assert.equal(eval0.isolated, false);
    assert.equal(eval0.sessions.length, 3, 'Must create 3 independent database sessions, not just the first DB');

    // With Docker running, all 3 (PostgreSQL, Redis, MongoDB) qualify for disposable container isolation_verified!
    const evalDocker = engine.previews.dbIsolation.evaluateIsolation(multiProj0, multiProj0.analysis!, true);
    assert.equal(evalDocker.isolationVerified, true);
    assert.equal(evalDocker.status, 'isolation_verified');
    assert.ok(evalDocker.sessions.every((s) => s.provisioningStrategy === 'docker_disposable_container'));

    // Without Docker: configure PostgreSQL & Redis — MongoDB still unconfigured -> MUST STAY BLOCKED!
    const pgRef = engine.credentials.storeSecret('postgresql://test:test@127.0.0.1:5432/app_test', { storageMode: 'session_only' }).ref;
    const redisRef = engine.credentials.storeSecret('redis://127.0.0.1:6379/2', { storageMode: 'session_only' }).ref;
    await engine.projects.updateConfiguration(multiDbId, { databaseRefs: { postgresql: pgRef, redis: redisRef } });
    const multiProj1 = (await engine.projects.getProject(multiDbId))!;
    const eval1 = engine.previews.dbIsolation.evaluateIsolation(multiProj1, multiProj1.analysis!, false);
    assert.equal(eval1.isolated, false, 'Must remain blocked while MongoDB is unconfigured');

    // Configure MongoDB with a LOCAL loopback URL WITHOUT disposable confirmation -> connection_configured, isolationVerified=false, isolated=false!
    const mongoRef = engine.credentials.storeSecret('mongodb://127.0.0.1:27017/app_preview_test', { storageMode: 'session_only' }).ref;
    await engine.projects.updateConfiguration(multiDbId, { databaseRefs: { mongodb: mongoRef } });
    const multiProjUnconfirmed = (await engine.projects.getProject(multiDbId))!;
    const evalUnconfirmed = engine.previews.dbIsolation.evaluateIsolation(multiProjUnconfirmed, multiProjUnconfirmed.analysis!, false);
    assert.equal(evalUnconfirmed.isolationVerified, false, 'Loopback URLs must NEVER claim container-verified isolation');
    assert.equal(evalUnconfirmed.isolated, false, 'Must require explicit disposableTestDbConfirmed when Docker is absent');
    assert.ok(evalUnconfirmed.sessions.every((s) => s.status === 'connection_configured'));

    // With explicit developer disposableTestDbConfirmed=true -> injects all 3 distinct env vars while STILL honestly marking isolationVerified=false!
    await engine.projects.updateConfiguration(multiDbId, { disposableTestDbConfirmed: true });
    const multiProj2 = (await engine.projects.getProject(multiDbId))!;
    const prov = engine.previews.dbIsolation.provisionForSession({
      project: multiProj2,
      analysis: multiProj2.analysis!,
      sessionDir: path.join(tempRoot, 'multi-sess'),
      workspaceDir: multiProj2.localPath,
      dockerAvailable: false,
    });
    assert.equal(prov.isolated, true);
    assert.equal(prov.isolationVerified, false, 'Even confirmed loopback DBs must NOT claim isolationVerified=true without disposable containers');
    assert.equal(prov.sessions.length, 3);
    assert.ok(prov.sessions.every((s) => s.status === 'connection_configured'));
    assert.ok(prov.env.POSTGRES_URL?.includes('127.0.0.1:5432'));
    assert.ok(prov.env.REDIS_URL?.includes('127.0.0.1:6379'));
    assert.ok(prov.env.MONGODB_URI?.includes('127.0.0.1:27017'));
    console.log('  PASS');

    // =========================================================================
    // UNI-TEST 6: Editable ApplicationProfile + New Universal MCP Tools
    // =========================================================================
    console.log('UNI-TEST 6: User-editable ApplicationProfile & new universal MCP tools...');
    const edited = await engine.projects.saveApplicationProfile(apiId, {
      businessDomain: { primary: 'finance', confidence: 1, evidence: ['Developer override'], optionalPackSuggested: null },
    });
    assert.equal(edited.userEdited, true);
    assert.equal(edited.businessDomain.primary, 'finance');

    const mcpProfile = (await handleMcpToolCall(engine, 'get_application_profile', { projectId: apiId })) as any;
    assert.equal(mcpProfile.businessDomain.primary, 'finance');
    const mcpMatrix = (await handleMcpToolCall(engine, 'get_adapter_support_matrix', {})) as any;
    assert.ok(Array.isArray(mcpMatrix.adapters) && mcpMatrix.adapters.length >= 10);
    const mcpProposed = (await handleMcpToolCall(engine, 'propose_workflow_test', {
      projectId: bookingId,
      instruction: 'Reject double bookings for identical slots',
      domainPack: 'booking',
    })) as any;
    assert.equal(mcpProposed.approved, false, 'MCP-proposed workflow MUST require explicit developer approval');
    assert.ok(mcpProposed.steps.length >= 3, 'Natural-language booking proposal should generate executable multi-step workflow');
    console.log('  PASS');

    // =========================================================================
    // UNI-TEST 7: True Multi-Service Preview (2 Backend Services + 1 Background Worker simultaneously!)
    // =========================================================================
    console.log('UNI-TEST 7: Multi-service preview orchestration (2 backend APIs + 1 background worker + full cleanup)...');
    const multiSvcDir = path.join(tempRoot, 'multi-service-live');
    writeFiles(multiSvcDir, {
      'auth-svc/package.json': JSON.stringify({
        name: 'auth-svc',
        main: 'server.js',
        scripts: { test: 'node -e "console.log(1)"', start: 'node server.js' },
      }),
      'auth-svc/server.js': `
        const http = require('node:http');
        http.createServer((req, res) => {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({ service: 'auth', path: req.url }));
        }).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('auth-svc listening'));
      `,
      'billing-svc/package.json': JSON.stringify({
        name: 'billing-svc',
        main: 'server.js',
        scripts: { test: 'node -e "console.log(1)"', start: 'node server.js' },
      }),
      'billing-svc/server.js': `
        const http = require('node:http');
        http.createServer((req, res) => {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({ service: 'billing', path: req.url }));
        }).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('billing-svc listening'));
      `,
      'job-worker/package.json': JSON.stringify({
        name: 'job-worker',
        scripts: { test: 'node -e "console.log(1)"', worker: 'node worker.js' },
      }),
      'job-worker/worker.js': `
        console.log('job-worker started in mode=' + process.env.VIBECI_WORKER_MODE);
        setInterval(() => console.log('worker heartbeat'), 5000);
      `,
    });
    const multiSvcProj = await engine.projects.connectLocalProject({ localPath: multiSvcDir, name: 'multi-service-live' });
    const multiPv = await engine.previews.startPreview(multiSvcProj.id);
    assert.equal(multiPv.running, true);
    assert.ok((multiPv.services?.length ?? 0) >= 3, `Expected >= 3 supervised preview services, got ${multiPv.services?.length}`);
    const backendsRunning = multiPv.services!.filter((s) => s.kind === 'backend_api' && s.status === 'running');
    const workersRunning = multiPv.services!.filter((s) => s.kind === 'worker' && s.status === 'running');
    assert.equal(backendsRunning.length, 2, 'Both backend microservices must run simultaneously on distinct ports');
    assert.equal(workersRunning.length, 1, 'Background worker must actually launch and run in preview');
    assert.notEqual(backendsRunning[0].port, backendsRunning[1].port, 'Microservices must use distinct loopback ports');

    // Verify gateway routes to BOTH microservices AND ApplicationTestingEngine verifies worker + secondary API!
    const authRes = await fetch(`${multiPv.previewUrl}/auth-svc/health`);
    const authJson = (await authRes.json()) as any;
    assert.equal(authJson.service, 'auth');
    const billingRes = await fetch(`${multiPv.previewUrl}/billing-svc/health`);
    const billingJson = (await billingRes.json()) as any;
    assert.equal(billingJson.service, 'billing');

    const appTestRes = await engine.appTester.runGenericTests({
      project: multiSvcProj,
      analysis: multiSvcProj.analysis!,
      previewUrl: multiPv.previewUrl ?? null,
      backendUrl: multiPv.backendUrl ?? null,
      databaseSessions: [],
      previewServices: multiPv.services,
    });
    assert.ok(appTestRes.checks.some((c) => c.category === 'worker' && c.status === 'passed'), 'Worker execution check must pass');
    assert.ok(appTestRes.checks.some((c) => c.name.includes('Service Health Probe') && c.status === 'passed'), 'Secondary service probe must pass');

    const cleanupRes = await engine.previews.stopPreview(multiSvcProj.id);
    assert.equal(cleanupRes?.processesStopped, true, 'All multi-service preview processes (backends + worker) must terminate cleanly');
    console.log('  PASS');

    console.log('\n✅ ALL 20-FIXTURE + MULTI-SERVICE UNIVERSAL CI/CD ACCEPTANCE TESTS PASSED!');
  } finally {
    await engine.shutdown();
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ UNIVERSAL CI/CD TEST FAILED:', err);
    process.exit(1);
  });
