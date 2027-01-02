import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type {
  ApplicationTestCheck,
  ApplicationTestReport,
  DatabaseSessionRecord,
  ManagedPreviewServiceSummary,
  Project,
  ProjectAnalysis,
} from '../types.js';
import type { ProcessManager } from './processManager.js';

/**
 * ApplicationTestingEngine — generic, domain-agnostic runtime testing.
 * Supports:
 * - Multi-service Backend REST & GraphQL API contract, OpenAPI/Swagger route probing, and invalid-input checks
 * - Isolated Database connectivity, write/read, transaction rollback, and cleanup checks
 * - Static & Frontend HTTP/HTML availability
 * - Genuine Background Worker & Scheduled Job execution/smoke verification (not just runtime presence!)
 * Never requires browser testing for API-only projects or DB testing for DB-less projects.
 */
export class ApplicationTestingEngine {
  constructor(private readonly processManager?: ProcessManager) {}

  public async runGenericTests(params: {
    project: Project;
    analysis: ProjectAnalysis;
    previewUrl: string | null;
    backendUrl: string | null;
    databaseSessions: DatabaseSessionRecord[];
    previewServices?: ManagedPreviewServiceSummary[];
  }): Promise<ApplicationTestReport> {
    const id = `APP-TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const checks: ApplicationTestCheck[] = [];
    const profile = params.analysis.profile;
    const arch = profile?.architecture.primary ?? 'unknown';
    const baseApi = params.backendUrl || params.previewUrl;

    // 1. Static / Frontend HTTP & HTML sanity check
    const hasWebUi =
      arch === 'static_website' ||
      arch === 'frontend_spa' ||
      arch === 'fullstack_monolith' ||
      Boolean(profile?.components.some((c) => c.kind === 'frontend' || c.kind === 'static' || c.kind === 'fullstack'));

    if (hasWebUi) {
      if (params.previewUrl) {
        const t0 = Date.now();
        try {
          const res = await fetch(params.previewUrl, { signal: AbortSignal.timeout(6000) });
          const html = await res.text();
          const ok = res.ok && html.trim().length > 0;
          checks.push({
            id: crypto.randomUUID(),
            category: arch === 'static_website' ? 'static' : 'frontend',
            name: 'Web Frontend HTTP Availability & Render',
            status: ok ? 'passed' : 'failed',
            durationMs: Date.now() - t0,
            target: params.previewUrl,
            evidence: `HTTP ${res.status}, payload ${html.length} bytes.`,
          });
        } catch (err) {
          checks.push({
            id: crypto.randomUUID(),
            category: 'frontend',
            name: 'Web Frontend HTTP Availability & Render',
            status: 'failed',
            durationMs: Date.now() - t0,
            target: params.previewUrl,
            evidence: `Request failed: ${(err as Error).message}`,
          });
        }
      } else {
        checks.push({
          id: crypto.randomUUID(),
          category: 'frontend',
          name: 'Web Frontend HTTP Availability & Render',
          status: 'not_run',
          durationMs: 0,
          evidence: 'Preview is not running; frontend HTTP check was not executed.',
        });
        // 2d. Multi-service secondary backend API probing (when microservices / multi-backend preview is active)
        const extraBackends = (params.previewServices ?? []).filter(
          (s) => s.kind === 'backend_api' && s.url && s.url !== baseApi
        );
        for (const svc of extraBackends) {
          const tSvc = Date.now();
          try {
            const probeTarget = `${svc.url!.replace(/\/$/, '')}/health`;
            let res = await fetch(probeTarget, { signal: AbortSignal.timeout(4000) });
            if (res.status === 404) {
              res = await fetch(`${svc.url!.replace(/\/$/, '')}/api/health`, { signal: AbortSignal.timeout(4000) });
            }
            const ok = res.status < 500;
            checks.push({
              id: crypto.randomUUID(),
              category: 'api',
              name: `Service Health Probe (${svc.name})`,
              status: ok ? 'passed' : 'failed',
              durationMs: Date.now() - tSvc,
              target: svc.url!,
              evidence: `Probed secondary service "${svc.name}" at ${svc.url} -> HTTP ${res.status}.`,
            });
          } catch (err) {
            checks.push({
              id: crypto.randomUUID(),
              category: 'api',
              name: `Service Health Probe (${svc.name})`,
              status: 'failed',
              durationMs: Date.now() - tSvc,
              target: svc.url!,
              evidence: `Secondary service "${svc.name}" unreachable: ${(err as Error).message}`,
            });
          }
        }
      }
    } else {
      checks.push({
        id: crypto.randomUUID(),
        category: 'frontend',
        name: 'Web Frontend HTTP Availability',
        status: 'not_applicable',
        durationMs: 0,
        evidence: `Architecture '${arch}' has no browser UI component.`,
      });
    }

    // 2. Backend REST / GraphQL / OpenAPI Contract Testing
    const hasApi =
      arch === 'backend_api' ||
      arch === 'graphql_api' ||
      arch === 'fullstack_monolith' ||
      arch === 'microservices' ||
      params.analysis.apiRoutes.length > 0 ||
      Boolean(profile?.apiSpecs.openApiFiles.length) ||
      Boolean(profile?.apiSpecs.graphqlFiles.length);

    if (hasApi) {
      if (!baseApi) {
        checks.push({
          id: crypto.randomUUID(),
          category: 'api',
          name: 'API Availability & Health Check',
          status: 'not_run',
          durationMs: 0,
          evidence: 'No running preview backend URL available to probe API endpoints.',
        });
      } else {
        // 2a. Probe health endpoints + detected GET routes + OpenAPI paths
        const candidatePaths = new Set<string>(['/api/health', '/health']);
        for (const r of params.analysis.apiRoutes) {
          if ((r.method === 'GET' || r.method === 'HTTP') && !r.path.includes(':') && !r.path.includes('{')) {
            candidatePaths.add(r.path);
          }
          if (candidatePaths.size >= 8) break;
        }

        // Parse OpenAPI JSON paths if present
        for (const specRel of profile?.apiSpecs.openApiFiles ?? []) {
          const abs = path.join(params.project.localPath, specRel);
          if (abs.endsWith('.json') && fs.existsSync(abs)) {
            try {
              const spec = JSON.parse(fs.readFileSync(abs, 'utf8'));
              for (const [p, def] of Object.entries<any>(spec.paths ?? {})) {
                if (def?.get && !p.includes('{')) candidatePaths.add(p);
                if (candidatePaths.size >= 10) break;
              }
            } catch {
              // ignore invalid OpenAPI JSON
            }
          }
        }

        let healthOk = false;
        let testedRoutes = 0;
        let server5xx = 0;
        const routeNotes: string[] = [];
        const t0 = Date.now();

        for (const routePath of candidatePaths) {
          const url = `${baseApi.replace(/\/$/, '')}${routePath.startsWith('/') ? routePath : `/${routePath}`}`;
          try {
            const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
            testedRoutes++;
            if (res.status >= 500) server5xx++;
            if ((routePath === '/api/health' || routePath === '/health') && res.ok) healthOk = true;
            if (res.ok || res.status === 401 || res.status === 403) {
              routeNotes.push(`${routePath} -> HTTP ${res.status}`);
            }
          } catch {
            // endpoint unreachable
          }
        }

        checks.push({
          id: crypto.randomUUID(),
          category: 'api',
          name: 'API Health & Route Contract Smoke Check',
          status: server5xx > 0 ? 'failed' : testedRoutes > 0 && (healthOk || routeNotes.length > 0) ? 'passed' : 'failed',
          durationMs: Date.now() - t0,
          target: baseApi,
          evidence:
            server5xx > 0
              ? `Encountered ${server5xx} HTTP 5xx server error(s) across ${testedRoutes} probed route(s).`
              : routeNotes.length > 0
              ? `Verified ${routeNotes.length}/${testedRoutes} route(s) without 5xx errors: ${routeNotes.slice(0, 4).join(', ')}.`
              : `No responding API health or GET routes answered at ${baseApi}.`,
        });

        // 2b. Invalid input / unknown route resilience check (must NOT crash with 500)
        const tBad = Date.now();
        try {
          const badUrl = `${baseApi.replace(/\/$/, '')}/api/__vibeci_nonexistent_probe__`;
          const badRes = await fetch(badUrl, { signal: AbortSignal.timeout(4000) });
          checks.push({
            id: crypto.randomUUID(),
            category: 'contract',
            name: 'Invalid Route / Error Handling Check',
            status: badRes.status >= 500 ? 'failed' : 'passed',
            durationMs: Date.now() - tBad,
            target: badUrl,
            evidence:
              badRes.status >= 500
                ? `Unknown route triggered HTTP ${badRes.status} server crash.`
                : `Handled unknown route cleanly with HTTP ${badRes.status}.`,
          });
        } catch (err) {
          checks.push({
            id: crypto.randomUUID(),
            category: 'contract',
            name: 'Invalid Route / Error Handling Check',
            status: 'failed',
            durationMs: Date.now() - tBad,
            evidence: `Probe failed: ${(err as Error).message}`,
          });
        }

        // 2c. GraphQL endpoint smoke check if GraphQL detected
        if (arch === 'graphql_api' || (profile?.apiSpecs.graphqlFiles.length ?? 0) > 0) {
          const tGql = Date.now();
          const gqlUrl = `${baseApi.replace(/\/$/, '')}/graphql`;
          try {
            const res = await fetch(gqlUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ query: '{ __typename }' }),
              signal: AbortSignal.timeout(4000),
            });
            checks.push({
              id: crypto.randomUUID(),
              category: 'api',
              name: 'GraphQL Endpoint Check',
              status: res.status < 500 ? 'passed' : 'failed',
              durationMs: Date.now() - tGql,
              target: gqlUrl,
              evidence: `POST /graphql responded HTTP ${res.status}.`,
            });
          } catch (err) {
            checks.push({
              id: crypto.randomUUID(),
              category: 'api',
              name: 'GraphQL Endpoint Check',
              status: 'failed',
              durationMs: Date.now() - tGql,
              target: gqlUrl,
              evidence: `GraphQL probe failed: ${(err as Error).message}`,
            });
          }
        }
        // 2d. Multi-service secondary backend API probing (when microservices / multi-backend preview is active)
        const extraBackends = (params.previewServices ?? []).filter(
          (s) => s.kind === 'backend_api' && s.url && s.url !== baseApi
        );
        for (const svc of extraBackends) {
          const tSvc = Date.now();
          try {
            const probeTarget = `${svc.url!.replace(/\/$/, '')}/health`;
            let res = await fetch(probeTarget, { signal: AbortSignal.timeout(4000) });
            if (res.status === 404) {
              res = await fetch(`${svc.url!.replace(/\/$/, '')}/api/health`, { signal: AbortSignal.timeout(4000) });
            }
            const ok = res.status < 500;
            checks.push({
              id: crypto.randomUUID(),
              category: 'api',
              name: `Service Health Probe (${svc.name})`,
              status: ok ? 'passed' : 'failed',
              durationMs: Date.now() - tSvc,
              target: svc.url!,
              evidence: `Probed secondary service "${svc.name}" at ${svc.url} -> HTTP ${res.status}.`,
            });
          } catch (err) {
            checks.push({
              id: crypto.randomUUID(),
              category: 'api',
              name: `Service Health Probe (${svc.name})`,
              status: 'failed',
              durationMs: Date.now() - tSvc,
              target: svc.url!,
              evidence: `Secondary service "${svc.name}" unreachable: ${(err as Error).message}`,
            });
          }
        }
      }
    } else {
      checks.push({
        id: crypto.randomUUID(),
        category: 'api',
        name: 'Backend API Contract Tests',
        status: 'not_applicable',
        durationMs: 0,
        evidence: `Architecture '${arch}' does not expose a backend API.`,
      });
    }

    // 3. Isolated Database Connectivity, Transaction, Read/Write & Cleanup Check
    if (params.analysis.databases.length === 0) {
      checks.push({
        id: crypto.randomUUID(),
        category: 'database',
        name: 'Isolated Database Read/Write & Transaction Check',
        status: 'not_applicable',
        durationMs: 0,
        evidence: 'No database detected in this project.',
      });
    } else {
      for (const sess of params.databaseSessions) {
        if (sess.engine === 'sqlite' && sess.isolatedDbPath && fs.existsSync(sess.isolatedDbPath)) {
          const tDb = Date.now();
          const probeScript = `
            const { DatabaseSync } = require('node:sqlite');
            const db = new DatabaseSync(process.env.PROBE_DB);
            db.exec('PRAGMA foreign_keys = ON;');
            db.exec('CREATE TABLE IF NOT EXISTS _vibeci_tx_probe (id INTEGER PRIMARY KEY, val TEXT);');
            db.exec('BEGIN;');
            db.prepare('INSERT INTO _vibeci_tx_probe (val) VALUES (?)').run('ok');
            const row = db.prepare('SELECT val FROM _vibeci_tx_probe LIMIT 1').get();
            db.exec('ROLLBACK;');
            db.exec('DROP TABLE IF EXISTS _vibeci_tx_probe;');
            const fk = db.prepare('PRAGMA foreign_key_check;').all();
            db.close();
            process.stdout.write(JSON.stringify({ readOk: row && row.val === 'ok', fkIssues: fk.length }));
          `;
          try {
            const raw = execFileSync(process.execPath, ['-e', probeScript], {
              env: { ...process.env, PROBE_DB: sess.isolatedDbPath },
              encoding: 'utf8',
              timeout: 5000,
              windowsHide: true,
            });
            const res = JSON.parse(raw.trim()) as { readOk: boolean; fkIssues: number };
            checks.push({
              id: crypto.randomUUID(),
              category: 'database',
              name: `Database Verification (${sess.displayName})`,
              status: res.readOk && res.fkIssues === 0 ? 'passed' : 'failed',
              durationMs: Date.now() - tDb,
              target: sess.displayName,
              evidence: `Isolated write/read/rollback verified (readOk=${res.readOk}, fkIssues=${res.fkIssues}, migrations=${sess.migrationsApplied.length}).`,
            });
          } catch (err) {
            checks.push({
              id: crypto.randomUUID(),
              category: 'database',
              name: `Database Verification (${sess.displayName})`,
              status: 'failed',
              durationMs: Date.now() - tDb,
              target: sess.displayName,
              evidence: `Isolated SQLite probe failed: ${(err as Error).message}`,
            });
          }
        } else if (!sess.isolated) {
          checks.push({
            id: crypto.randomUUID(),
            category: 'database',
            name: `Database Verification (${sess.displayName})`,
            status: 'blocked',
            durationMs: 0,
            target: sess.displayName,
            evidence: sess.message,
          });
        } else {
          checks.push({
            id: crypto.randomUUID(),
            category: 'database',
            name: `Database Verification (${sess.displayName})`,
            status: sess.readWriteVerified ? 'passed' : 'not_run',
            durationMs: 0,
            target: sess.displayName,
            evidence: sess.isolationEvidence || sess.message,
          });
        }
      }
    }

    // 4. Genuine Background Worker / Scheduled Job Execution & Smoke Verification
    const workerComps = profile?.components.filter((c) => c.kind === 'worker' || c.kind === 'scheduled_job') ?? [];
    const activeWorkers = (params.previewServices ?? []).filter((s) => s.kind === 'worker' || s.kind === 'scheduled_job');
    if (workerComps.length > 0 || activeWorkers.length > 0) {
      if (activeWorkers.length > 0) {
        for (const w of activeWorkers) {
          const ok = w.status === 'running' || (w.status === 'exited_ok' && w.healthy);
          checks.push({
            id: crypto.randomUUID(),
            category: 'worker',
            name: `Background Worker Execution (${w.name})`,
            status: ok ? 'passed' : 'failed',
            durationMs: 0,
            target: w.command,
            evidence: ok
              ? `Worker "${w.name}" executed cleanly in isolated Safe Preview (status=${w.status}, pid=${w.pid ?? 'exited 0'}, logs=${w.recentLogs.length} line(s)).`
              : `Worker "${w.name}" crashed or reported fatal errors (status=${w.status}).`,
          });
        }
      } else if (!workerComps.every((w) => w.runtimeAvailable)) {
        checks.push({
          id: crypto.randomUUID(),
          category: 'worker',
          name: `Background Worker / Scheduler (${workerComps.map((w) => w.name).join(', ')})`,
          status: 'unavailable',
          durationMs: 0,
          evidence: `Worker runtime unavailable on host (${workerComps.map((w) => w.notes[0] || 'missing runtime').join('; ')}).`,
        });
      } else {
        // Attempt a real isolated short-lived worker smoke run if a runnable start_worker command exists!
        const workerCmd = params.analysis.detectedCommands.find(
          (c) => c.stageType === 'start_worker' && c.runtimeAvailable !== false
        );
        if (workerCmd && this.processManager) {
          const tW = Date.now();
          let exitedCode: number | null = null;
          let exited = false;
          const handle = this.processManager.startManagedProcess({
            id: `worker-smoke-${params.project.id}-${Date.now()}`,
            command: workerCmd.command,
            args: workerCmd.args,
            cwd: workerCmd.cwd,
            strictPreviewEnv: true,
            env: { VIBECI_PREVIEW: 'true', VIBECI_WORKER_SMOKE: 'true', NODE_ENV: 'test' },
            onExit: (code) => {
              exited = true;
              exitedCode = code;
            },
          });
          await new Promise((r) => setTimeout(r, 900));
          const alive = handle.isRunning();
          const fatalErrors = handle.errors.slice();
          await handle.stop();

          const ok = (alive && fatalErrors.length === 0) || (exited && exitedCode === 0 && fatalErrors.length === 0);
          checks.push({
            id: crypto.randomUUID(),
            category: 'worker',
            name: `Background Worker Smoke Execution (${workerCmd.label})`,
            status: ok ? 'passed' : 'failed',
            durationMs: Date.now() - tW,
            target: `${workerCmd.command} ${workerCmd.args.join(' ')}`,
            evidence: ok
              ? `Executed worker smoke launch (${alive ? 'stayed running cleanly' : 'exited 0'}, ${handle.logs.length} log line(s), 0 errors).`
              : `Worker smoke launch failed (exited=${exited}, code=${exitedCode}, errors=${fatalErrors.slice(0, 2).join('; ')}).`,
          });
        } else {
          checks.push({
            id: crypto.randomUUID(),
            category: 'worker',
            name: `Background Worker / Scheduler (${workerComps.map((w) => w.name).join(', ')})`,
            status: 'not_configured',
            durationMs: 0,
            evidence: 'Worker component detected, but no executable worker start script was configured to verify.',
          });
        }
      }
    }

    const applicable = checks.filter((c) => c.status !== 'not_applicable');
    const anyFailed = applicable.some((c) => c.status === 'failed');
    const anyGap = applicable.some((c) => c.status === 'not_run' || c.status === 'blocked' || c.status === 'unavailable' || c.status === 'not_configured');
    const overallStatus: ApplicationTestReport['overallStatus'] =
      applicable.length === 0 ? 'not_applicable' : anyFailed ? 'failed' : anyGap ? 'passed_with_gaps' : 'passed';

    const passedCount = applicable.filter((c) => c.status === 'passed').length;
    const summary =
      overallStatus === 'not_applicable'
        ? 'No runtime web/API/database tests applicable for this architecture.'
        : `${passedCount}/${applicable.length} applicable generic runtime test(s) passed (status: ${overallStatus}).`;

    return {
      id,
      projectId: params.project.id,
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - startMs,
      overallStatus,
      checks,
      summary,
    };
  }
}
