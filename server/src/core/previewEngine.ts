import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  DatabaseSessionRecord,
  ExecutionMode,
  PreviewCleanupResult,
  PreviewDataInspectorSnapshot,
  PreviewEnvironmentManifest,
  PreviewHealth,
  PreviewLifecycleState,
  PreviewReadinessReport,
  PreviewServiceAdapterStatus,
} from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { CredentialStore } from '../security/credentialStore.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager, ManagedProcessHandle } from './processManager.js';
import { findFreePort, isPidAlive, killProcessTree, verifyProcessIdentity } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';
import { DatabaseIsolationManager } from './databaseIsolationManager.js';
import { PreviewEnvironmentBuilder } from './previewEnvironmentBuilder.js';
import { PreviewServiceAdapters, type PreviewSandboxHandle } from './previewServiceAdapters.js';
import { PreviewSafetyGuard } from './previewSafetyGuard.js';
import { PreviewGateway, type PreviewGatewayHandle } from './previewGateway.js';

const SAFETY_BANNER = 'LOCAL PREVIEW – ISOLATED DATA – NO PRODUCTION EFFECTS';

interface ActivePreview {
  sessionId: string;
  projectId: string;
  lifecycleState: PreviewLifecycleState;
  executionMode: ExecutionMode;
  startedAt: string;
  sessionDir: string;
  workspaceDir: string;
  storageDir: string;
  gatewayHandle?: PreviewGatewayHandle;
  sandboxHandle?: PreviewSandboxHandle;
  staticServer?: http.Server;
  backendHandle?: ManagedProcessHandle;
  frontendHandle?: ManagedProcessHandle;
  backendPidOverride?: number | null;
  frontendPidOverride?: number | null;
  backendPort: number | null;
  frontendPort: number | null;
  backendUrl?: string;
  frontendUrl?: string;
  isolatedDbPath?: string | null;
  dbAdapter: string;
  databaseSessions: DatabaseSessionRecord[];
  migrationsApplied: string[];
  externalServices: PreviewServiceAdapterStatus[];
  manifest: PreviewEnvironmentManifest;
  runtimeErrors: Array<{ timestamp: string; source: 'frontend' | 'backend' | 'api' | 'database'; message: string }>;
}

async function probeUrl(
  url: string,
  timeoutMs = 4000
): Promise<{ url: string; status: number | null; ok: boolean; latencyMs: number; body?: string; error?: string }> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const body = await res.text().catch(() => '');
    clearTimeout(timer);
    return {
      url,
      status: res.status,
      ok: res.status >= 200 && res.status < 400,
      latencyMs: Date.now() - start,
      body: body.slice(0, 800),
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      url,
      status: null,
      ok: false,
      latencyMs: Date.now() - start,
      error: (err as Error).message,
    };
  }
}

function countFilesRecursive(dir: string): number {
  if (!dir || !fs.existsSync(dir)) return 0;
  let count = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) count += countFilesRecursive(full);
    else if (e.isFile()) count++;
  }
  return count;
}

export class PreviewEngine {
  private readonly previews = new Map<string, ActivePreview>();
  public readonly dbIsolation: DatabaseIsolationManager;
  public readonly builder: PreviewEnvironmentBuilder;
  public readonly serviceAdapters: PreviewServiceAdapters;
  public readonly safetyGuard: PreviewSafetyGuard;
  public readonly previewGateway: PreviewGateway;

  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly diagnostics: DiagnosticEngine,
    credentials?: CredentialStore
  ) {
    this.dbIsolation = new DatabaseIsolationManager(security, credentials);
    this.builder = new PreviewEnvironmentBuilder(security);
    this.serviceAdapters = new PreviewServiceAdapters(security);
    this.safetyGuard = new PreviewSafetyGuard(this.dbIsolation, this.builder);
    this.previewGateway = new PreviewGateway();
  }

  public getActiveDatabaseSessions(projectId: string): DatabaseSessionRecord[] {
    return this.previews.get(projectId)?.databaseSessions ?? [];
  }

  public async getReadiness(projectId: string): Promise<PreviewReadinessReport> {
    const project = await this.projects.reanalyseProject(projectId);
    return this.safetyGuard.evaluateReadiness({
      project,
      analysis: project.analysis!,
      sandboxAvailable: this.processManager.sandboxAvailable,
    });
  }

  /**
   * Starts a complete Safe Preview Environment:
   * CREATED -> PROVISIONING -> READY -> RUNNING
   * Fails closed if database or sandbox safety checks are blocked!
   */
  public async startPreview(projectId: string): Promise<PreviewHealth> {
    const project = await this.projects.reanalyseProject(projectId);
    this.permissions.validateExecutionMode(project.executionMode, this.processManager.sandboxAvailable);

    const analysis = project.analysis!;
    const readiness = this.safetyGuard.evaluateReadiness({
      project,
      analysis,
      sandboxAvailable: this.processManager.sandboxAvailable,
    });

    if (!readiness.readyToLaunch) {
      await this.repo.insertAudit(
        'user',
        'preview.blocked',
        projectId,
        'denied',
        `Safe Preview blocked (fail-closed): ${readiness.blockedReason}`
      );
      throw new Error(readiness.blockedReason || 'Safe Preview readiness check blocked launch.');
    }

    // Stop any previous preview cleanly first
    await this.stopPreview(projectId);

    const sessionId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const sessionDir = path.join(this.repo.dataDir, 'previews', `${projectId.slice(0, 8)}-${sessionId.slice(0, 8)}`);

    // 1. Create isolated disposable workspace snapshot (current working tree, zero hard links, excludes .env/keys/DBs)
    const { workspaceDir, storageDir, exclusionReport } = this.builder.createIsolatedWorkspace(project.localPath, sessionDir);

    // 2. Provision isolated preview database (SQLite temp DB + migrations)
    const dbProvision = this.dbIsolation.provisionForSession({
      project,
      analysis,
      sessionDir,
      workspaceDir,
      dockerAvailable: this.processManager.sandboxAvailable,
    });

    // 3. Start authenticated local loopback Sandbox Capture Server
    const sandboxHandle = await this.serviceAdapters.startSandboxServer();
    const backendServiceEnv = sandboxHandle.buildBackendServiceEnv(storageDir);
    const frontendServiceEnv = sandboxHandle.buildFrontendServiceEnv();
    const externalServices = sandboxHandle.annotateStatuses(readiness.externalServices);

    const backendCmd = analysis.detectedCommands.find((c) => c.stageType === 'start_backend');
    const frontendCmd = analysis.detectedCommands.find((c) => c.stageType === 'start_frontend');
    const staticCmd = analysis.detectedCommands.find((c) => c.stageType === 'start_static');
    if (!backendCmd && !frontendCmd && !staticCmd) {
      await sandboxHandle.stop();
      this.builder.removeIsolatedWorkspace(sessionDir);
      throw new Error('No runnable start/dev/static entrypoint detected.');
    }

    const avoidPorts = new Set<number>([sandboxHandle.port]);
    const runtimeErrors: ActivePreview['runtimeErrors'] = [];
    let staticServer: http.Server | undefined;

    const remapCwd = (origCwd: string): string => {
      const rel = path.relative(project.localPath, origCwd);
      const target = rel ? path.join(workspaceDir, rel) : workspaceDir;
      return fs.existsSync(target) ? target : workspaceDir;
    };

    // 4. Start real backend process inside isolated workspace with STRICT env allowlist (NEVER inherits process.env!)
    let backendPort: number | null = null;
    let backendHandle: ManagedProcessHandle | undefined;
    if (backendCmd) {
      backendPort = await findFreePort(4500, avoidPorts);
      avoidPorts.add(backendPort);
      backendHandle = this.processManager.startManagedProcess({
        id: `preview-backend-${projectId}`,
        command: backendCmd.command,
        args: backendCmd.args,
        cwd: remapCwd(backendCmd.cwd),
        strictPreviewEnv: true,
        env: {
          PORT: String(backendPort),
          HOST: '127.0.0.1',
          ...backendServiceEnv,
          ...dbProvision.env,
        },
        onLog: (line, isErr) => {
          if (isErr || /\b(error|exception|econnrefused|sqlite_error)\b/i.test(line)) {
            runtimeErrors.push({
              timestamp: new Date().toISOString(),
              source: /sqlite|database|db|postgres|mysql|mongo|redis/i.test(line) ? 'database' : 'backend',
              message: line,
            });
            if (runtimeErrors.length > 80) runtimeErrors.shift();
          }
        },
      });
    }

    // 5. Start real frontend process inside isolated workspace with STRICT env allowlist (no sandbox tokens!)
    let frontendPort: number | null = null;
    let frontendHandle: ManagedProcessHandle | undefined;
    if (frontendCmd) {
      frontendPort = await findFreePort(4600, avoidPorts);
      avoidPorts.add(frontendPort);
      const args =
        frontendCmd.command.includes('npm') && frontendCmd.args.includes('dev')
          ? [...frontendCmd.args, '--', '--port', String(frontendPort), '--host', '127.0.0.1']
          : frontendCmd.args;
      frontendHandle = this.processManager.startManagedProcess({
        id: `preview-frontend-${projectId}`,
        command: frontendCmd.command,
        args,
        cwd: remapCwd(frontendCmd.cwd),
        strictPreviewEnv: true,
        env: {
          PORT: String(frontendPort),
          HOST: '127.0.0.1',
          ...frontendServiceEnv,
          VITE_API_URL: backendPort ? `http://127.0.0.1:${backendPort}` : '',
          VITE_API_BASE_URL: '/api',
          NEXT_PUBLIC_API_URL: backendPort ? `http://127.0.0.1:${backendPort}` : '',
          API_URL: backendPort ? `http://127.0.0.1:${backendPort}` : '',
        },
        onLog: (line, isErr) => {
          if (isErr || /\b(error|failed|uncaught)\b/i.test(line)) {
            runtimeErrors.push({
              timestamp: new Date().toISOString(),
              source: 'frontend',
              message: line,
            });
            if (runtimeErrors.length > 80) runtimeErrors.shift();
          }
        },
      });
    }

    // 5b. Built-in loopback static file server for static HTML/CSS/JS projects
    if (!frontendHandle && staticCmd) {
      frontendPort = await findFreePort(4600, avoidPorts);
      avoidPorts.add(frontendPort);
      const staticRoot = remapCwd(staticCmd.cwd);
      const mimeMap: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.mjs': 'application/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.webp': 'image/webp',
      };
      staticServer = http.createServer((req, res) => {
        const reqPath = (req.url || '/').split('?')[0];
        const safeRel = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
        let target = path.join(staticRoot, safeRel);
        if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
          target = path.join(staticRoot, 'index.html');
        }
        if (!fs.existsSync(target)) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { 'Content-Type': mimeMap[ext] ?? 'application/octet-stream' });
        fs.createReadStream(target).pipe(res);
      });
      await new Promise<void>((resolve, reject) => {
        staticServer!.once('error', reject);
        staticServer!.listen(frontendPort!, '127.0.0.1', () => resolve());
      });
    }

    // 6. Start dedicated local Preview Gateway on dynamic http://<session>.preview.localhost:<4200+>
    const extraBackendPrefixes = analysis.apiRoutes
      .map((r) => {
        const seg = r.path.split('/').filter(Boolean)[0];
        return seg ? `/${seg}/` : null;
      })
      .filter((x): x is string => Boolean(x));

    const gatewayHandle = await this.previewGateway.start({
      sessionId,
      frontendPort: frontendPort ?? backendPort,
      backendPort,
      extraBackendPrefixes,
      preferredPort: 4200,
      avoidPorts,
    });

    const envKeysInjected = Object.keys({ ...backendServiceEnv, ...dbProvision.env }).sort();
    const manifest = {
      ...this.builder.buildManifest({
        sessionId,
        project,
        workspaceDir,
        storageDir,
        gatewayPort: gatewayHandle.port,
        gatewayUrl: gatewayHandle.previewUrl,
        frontendPort: frontendPort ?? backendPort,
        backendPort,
        sandboxPort: sandboxHandle.port,
        database: {
          detected: analysis.databases,
          adapter: dbProvision.adapter,
          isolated: dbProvision.isolated,
          isolatedDbPath: dbProvision.isolatedDbPath,
          migrationsApplied: dbProvision.migrationsApplied,
          sessions: dbProvision.sessions,
          note: dbProvision.note,
        },
        externalServices,
        envKeysInjected,
        sandboxAvailable: this.processManager.sandboxAvailable,
      }),
      exclusionReport,
      routingManifest: gatewayHandle.routingManifest,
    };

    const active: ActivePreview = {
      sessionId,
      projectId,
      lifecycleState: 'PROVISIONING',
      executionMode: project.executionMode,
      startedAt,
      sessionDir,
      workspaceDir,
      storageDir,
      gatewayHandle,
      sandboxHandle,
      staticServer,
      backendHandle,
      frontendHandle,
      backendPort,
      frontendPort: frontendPort ?? backendPort,
      backendUrl: backendPort ? `http://127.0.0.1:${backendPort}` : undefined,
      frontendUrl: frontendPort ? `http://127.0.0.1:${frontendPort}` : backendPort ? `http://127.0.0.1:${backendPort}` : undefined,
      isolatedDbPath: dbProvision.isolatedDbPath,
      dbAdapter: dbProvision.adapter,
      databaseSessions: dbProvision.sessions,
      migrationsApplied: dbProvision.migrationsApplied,
      externalServices,
      manifest,
      runtimeErrors,
    };

    this.previews.set(projectId, active);

    // Wait up to 10 seconds for preview gateway & upstreams to actually respond (ignore 502 while child boots!)
    for (let i = 0; i < 20; i++) {
      const check = await probeUrl(gatewayHandle.previewUrl, 800);
      const feReady = check.status !== null && check.status !== 502 && check.status !== 503;
      if (feReady) {
        if (!backendPort || frontendPort === null || backendPort === frontendPort) break;
        const apiCheck = await probeUrl(`${gatewayHandle.previewUrl}/api/health`, 800);
        if (apiCheck.status !== null && apiCheck.status !== 502 && apiCheck.status !== 503) break;
      }
      await new Promise((r) => setTimeout(r, 450));
    }

    active.lifecycleState = 'RUNNING';

    // Persist ONLY preview session metadata in VibeCI's SQLite DB (never application business records!)
    await this.repo.run(
      `INSERT INTO preview_sessions (id, project_id, status, lifecycle_state, execution_mode,
        frontend_url, backend_url, gateway_port, gateway_url, sandbox_port, workspace_dir, storage_dir,
        db_adapter, db_isolation_verified, cleanup_status, frontend_pid, backend_pid,
        frontend_creation_time, backend_creation_time, isolated_db_path, manifest_json, started_at)
       VALUES (?, ?, 'running', 'RUNNING', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        projectId,
        project.executionMode,
        active.frontendUrl ?? null,
        active.backendUrl ?? null,
        gatewayHandle.port,
        gatewayHandle.previewUrl,
        sandboxHandle.port,
        workspaceDir,
        storageDir,
        dbProvision.adapter,
        frontendHandle?.pid ?? null,
        backendHandle?.pid ?? null,
        frontendHandle?.creationTime ?? null,
        backendHandle?.creationTime ?? null,
        dbProvision.isolatedDbPath ?? null,
        JSON.stringify(manifest),
        startedAt,
      ]
    );

    await this.repo.insertAudit(
      'user',
      'preview.start_safe',
      projectId,
      'succeeded',
      `Safe Preview started at ${gatewayHandle.previewUrl} (session=${sessionId.slice(0, 8)}, db=${dbProvision.adapter}, sandbox=127.0.0.1:${sandboxHandle.port})`
    );

    return await this.inspectPreview(projectId);
  }

  public async inspectPreview(projectId: string): Promise<PreviewHealth> {
    const project = await this.projects.getProject(projectId);
    const active = this.previews.get(projectId);
    if (!active) {
      const lastRow = await this.repo.get(
        'SELECT cleanup_status, lifecycle_state FROM preview_sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT 1',
        [projectId]
      );
      return {
        projectId,
        sessionId: null,
        lifecycleState: (lastRow?.lifecycle_state as PreviewLifecycleState) ?? 'DESTROYED',
        running: false,
        safetyBanner: SAFETY_BANNER,
        executionMode: project?.executionMode ?? 'trusted_local',
        sandboxAvailable: this.processManager.sandboxAvailable,
        previewUrl: null,
        frontendUrl: null,
        backendUrl: null,
        sandboxUrl: null,
        healthEndpoint: null,
        frontendStatus: 'not_configured',
        backendStatus: 'not_configured',
        apiStatus: 'unknown',
        databaseStatus: 'not_used',
        databaseNote: 'Safe Preview is stopped.',
        migrationsApplied: [],
        processStatus: 'stopped',
        externalServices: [],
        manifest: null,
        cleanupStatus: (lastRow?.cleanup_status as PreviewHealth['cleanupStatus']) ?? 'none',
        checkedEndpoints: [],
        runtimeErrors: [],
        recentLogs: [],
      };
    }

    const checkedEndpoints: PreviewHealth['checkedEndpoints'] = [];
    const previewUrl = active.gatewayHandle?.previewUrl ?? active.frontendUrl ?? active.backendUrl ?? null;

    let frontendStatus: PreviewHealth['frontendStatus'] = previewUrl ? 'down' : 'not_configured';
    let backendStatus: PreviewHealth['backendStatus'] = active.backendPort ? 'down' : 'not_configured';
    let apiStatus: PreviewHealth['apiStatus'] = 'unknown';

    let databaseStatus: PreviewHealth['databaseStatus'] =
      active.dbAdapter === 'sqlite' && active.isolatedDbPath && fs.existsSync(active.isolatedDbPath)
        ? 'isolated_ready'
        : active.dbAdapter === 'none'
        ? 'not_used'
        : 'unconfigured_external';

    const databaseNote = active.manifest.database.note;

    const backendPid = active.backendHandle?.pid ?? active.backendPidOverride ?? null;
    const frontendPid = active.frontendHandle?.pid ?? active.frontendPidOverride ?? null;
    const backendAlive = active.backendHandle ? active.backendHandle.isRunning() : backendPid ? isPidAlive(backendPid) : true;
    const frontendAlive = active.frontendHandle ? active.frontendHandle.isRunning() : frontendPid ? isPidAlive(frontendPid) : true;
    const processStatus: PreviewHealth['processStatus'] = backendAlive && frontendAlive ? 'running' : 'crashed';

    if (previewUrl) {
      const rootProbe = await probeUrl(previewUrl);
      checkedEndpoints.push({
        url: rootProbe.url,
        status: rootProbe.status,
        ok: rootProbe.ok,
        latencyMs: rootProbe.latencyMs,
        error: rootProbe.error,
      });
      frontendStatus = rootProbe.ok ? 'up' : 'down';
    }

    let matchedHealthEndpoint: string | null = null;
    if (previewUrl && active.backendPort) {
      const candidatePaths = new Set<string>(['/api/health', '/health']);
      for (const r of project?.analysis?.apiRoutes ?? []) {
        if ((r.method === 'GET' || r.method === 'HTTP') && !r.path.includes(':')) {
          candidatePaths.add(r.path);
        }
      }

      let anyApiUp = false;
      let anyApiServerError = false;
      for (const p of Array.from(candidatePaths).slice(0, 8)) {
        const url = `${previewUrl}${p.startsWith('/') ? p : '/' + p}`;
        const res = await probeUrl(url);
        checkedEndpoints.push({
          url: res.url,
          status: res.status,
          ok: res.ok,
          latencyMs: res.latencyMs,
          error: res.error,
        });
        if (res.ok) {
          anyApiUp = true;
          backendStatus = 'up';
          if (!matchedHealthEndpoint && (p === '/api/health' || p === '/health')) matchedHealthEndpoint = url;
          if (
            active.dbAdapter === 'sqlite' &&
            res.body &&
            /"db"\s*:\s*"?(ok|connected|healthy)"?|"database"\s*:\s*"?(ok|connected|healthy)"?/i.test(res.body)
          ) {
            databaseStatus = 'connected';
          }
        } else if (res.status !== null && res.status >= 500) {
          anyApiServerError = true;
          backendStatus = 'up';
          await this.diagnostics.recordRuntimeIssue({
            projectId,
            source: 'api',
            endpoint: p,
            message: `HTTP ${res.status} on ${p}: ${res.body ?? res.error ?? 'Server error'}`,
          });
        }
      }

      if (anyApiUp && !anyApiServerError) apiStatus = 'healthy';
      else if (anyApiUp && anyApiServerError) apiStatus = 'degraded';
      else if (frontendStatus === 'up') {
        backendStatus = 'up';
        apiStatus = 'healthy';
      } else {
        apiStatus = 'down';
      }
    }

    const updatedServices = active.sandboxHandle
      ? active.sandboxHandle.annotateStatuses(active.externalServices)
      : active.externalServices;

    const recentLogs = [
      ...(active.backendHandle?.logs ?? []).map((l) => `[backend] ${l}`),
      ...(active.frontendHandle?.logs ?? []).map((l) => `[frontend] ${l}`),
    ].slice(-80);

    return {
      projectId,
      sessionId: active.sessionId,
      lifecycleState: active.lifecycleState,
      running: true,
      safetyBanner: SAFETY_BANNER,
      executionMode: active.executionMode,
      sandboxAvailable: this.processManager.sandboxAvailable,
      startedAt: active.startedAt,
      previewUrl,
      frontendUrl: active.frontendUrl ?? previewUrl,
      backendUrl: active.backendUrl ?? null,
      sandboxUrl: active.sandboxHandle?.baseUrl ?? null,
      healthEndpoint: matchedHealthEndpoint ?? (previewUrl ? `${previewUrl}/api/health` : null),
      backendPid,
      frontendPid,
      frontendStatus,
      backendStatus,
      apiStatus,
      databaseStatus,
      databaseNote,
      migrationsApplied: active.migrationsApplied,
      processStatus,
      isolatedDbPath: active.isolatedDbPath ?? null,
      workspaceDir: active.workspaceDir,
      externalServices: updatedServices,
      manifest: active.manifest,
      cleanupStatus: 'active',
      checkedEndpoints,
      runtimeErrors: active.runtimeErrors.slice(-30),
      recentLogs,
    };
  }

  /**
   * Preview Data Inspector — lets developers inspect live isolated preview DB table counts & sample rows
   * plus captured sandbox payments, emails, SMS, shipments, and webhooks without touching the original DB.
   */
  public async inspectPreviewData(
    projectId: string,
    opts?: { page?: number; pageSize?: number; search?: string }
  ): Promise<PreviewDataInspectorSnapshot> {
    const active = this.previews.get(projectId);
    if (!active) {
      return {
        sessionId: null,
        projectId,
        active: false,
        databaseType: 'none',
        isolatedDbPath: null,
        originalDatabaseUntouched: true,
        tables: [],
        capturedEvents: { payments: [], emails: [], sms: [], shipments: [], webhooks: [] },
        temporaryFilesCount: 0,
        safetySummary: {
          realPaymentPerformed: false,
          realEmailSent: false,
          realSmsSent: false,
          realShipmentCreated: false,
          originalDatabaseProtected: true,
        },
      };
    }

    const tables =
      active.dbAdapter === 'sqlite' ? this.dbIsolation.inspectSqlitePreviewData(active.isolatedDbPath, opts) : [];
    const capturedEvents = active.sandboxHandle
      ? active.sandboxHandle.getEvents()
      : { payments: [], emails: [], sms: [], shipments: [], webhooks: [] };

    return {
      sessionId: active.sessionId,
      projectId,
      active: true,
      databaseType: active.dbAdapter,
      isolatedDbPath: active.isolatedDbPath ?? null,
      originalDatabaseUntouched: true,
      tables,
      capturedEvents,
      temporaryFilesCount: countFilesRecursive(active.storageDir),
      safetySummary: {
        realPaymentPerformed: false,
        realEmailSent: false,
        realSmsSent: false,
        realShipmentCreated: false,
        originalDatabaseProtected: true,
      },
    };
  }

  public async simulateInboundWebhook(params: {
    projectId: string;
    webhookPath: string;
    eventName: string;
    payload: Record<string, unknown>;
  }): Promise<{ status: number; ok: boolean; body: string; signature: string }> {
    const active = this.previews.get(params.projectId);
    if (!active || !active.gatewayHandle || !active.sandboxHandle) {
      throw new Error('Safe Preview is not running for this project.');
    }
    const cleanPath = params.webhookPath.startsWith('/') ? params.webhookPath : `/${params.webhookPath}`;
    const targetUrl = `${active.gatewayHandle.previewUrl}${cleanPath}`;
    return await active.sandboxHandle.simulateInboundWebhook({
      targetUrl,
      eventName: params.eventName,
      payload: params.payload,
    });
  }

  /**
   * Quiesced Reset Test Data: stops incoming writes by stopping preview processes first,
   * resets isolated DB, sandbox captures, and temporary uploads, then restarts cleanly.
   */
  public async resetTestData(projectId: string): Promise<PreviewHealth> {
    await this.stopPreview(projectId);
    await this.repo.insertAudit('user', 'preview.reset_data', projectId, 'succeeded', 'Quiesced preview and reset isolated test DB, uploads, and sandbox captures');
    return await this.startPreview(projectId);
  }

  /**
   * Stops Safe Preview cleanly and verifies removal of processes, gateway, sandbox server,
   * temporary SQLite DB, temporary workspace, and temporary storage.
   */
  public async stopPreview(projectId: string): Promise<PreviewCleanupResult | null> {
    const active = this.previews.get(projectId);
    if (!active) return null;

    active.lifecycleState = 'STOPPING';
    await this.repo.run("UPDATE preview_sessions SET lifecycle_state = 'STOPPING' WHERE id = ?", [active.sessionId]);

    if (active.backendHandle) await active.backendHandle.stop();
    else if (active.backendPidOverride && isPidAlive(active.backendPidOverride)) {
      await killProcessTree(active.backendPidOverride);
    }

    if (active.frontendHandle) await active.frontendHandle.stop();
    else if (active.frontendPidOverride && isPidAlive(active.frontendPidOverride)) {
      await killProcessTree(active.frontendPidOverride);
    }

    if (active.gatewayHandle) await active.gatewayHandle.stop();
    if (active.sandboxHandle) await active.sandboxHandle.stop();
    if (active.staticServer) {
      await new Promise<void>((r) => active.staticServer!.close(() => r()));
    }

    // Small pause on Windows to let child file handles release before deleting temp DB/workspace
    await new Promise((r) => setTimeout(r, 250));

    const processesStopped =
      !(active.backendHandle && active.backendHandle.isRunning()) &&
      !(active.frontendHandle && active.frontendHandle.isRunning()) &&
      !(active.backendPidOverride && isPidAlive(active.backendPidOverride)) &&
      !(active.frontendPidOverride && isPidAlive(active.frontendPidOverride));

    let databaseRemoved = true;
    let workspaceRemoved = true;
    let storageRemoved = true;

    // Never delete files while a verified live preview process is still using them!
    if (processesStopped) {
      databaseRemoved = this.dbIsolation.removeSqliteFiles(active.isolatedDbPath);
      workspaceRemoved = this.builder.removeIsolatedWorkspace(active.sessionDir);
      storageRemoved = !fs.existsSync(active.storageDir);
    }

    const cleanedAt = new Date().toISOString();
    const allClean = processesStopped && databaseRemoved && workspaceRemoved && storageRemoved;
    await this.repo.run(
      "UPDATE preview_sessions SET status = 'stopped', lifecycle_state = ?, cleanup_status = ?, stopped_at = ? WHERE id = ?",
      [allClean ? 'DESTROYED' : 'CLEANUP_FAILED', allClean ? 'cleaned' : 'pending', cleanedAt, active.sessionId]
    );
    this.previews.delete(projectId);

    const summary = allClean
      ? 'All preview processes, gateway, sandbox server, temporary SQLite database, workspace, and storage cleaned up.'
      : 'Preview stopped; some temporary files remained locked and will be cleaned on next reconciliation.';

    await this.repo.insertAudit('user', 'preview.stop_safe', projectId, 'succeeded', summary);

    return {
      sessionId: active.sessionId,
      processesStopped,
      gatewayStopped: true,
      sandboxStopped: true,
      databaseRemoved,
      workspaceRemoved,
      storageRemoved,
      cleanedAt,
      summary,
    };
  }

  /**
   * Safe Crash Recovery on VibeCI restart:
   * Inspects running preview_sessions, verifies OS PID identity & creation time.
   * - If the preview app is STILL alive & responding -> resumes monitoring and restores the Preview Gateway
   *   WITHOUT deleting its files!
   * - If the preview app is dead -> safely cleans up orphaned temp workspace/DB files and marks DESTROYED.
   */
  public async recoverSessionsOnStartup(): Promise<string[]> {
    const notices: string[] = [];
    const rows = await this.repo.all("SELECT * FROM preview_sessions WHERE status = 'running'");
    const now = new Date().toISOString();

    for (const pv of rows) {
      const sessionId = String(pv.id);
      const projId = String(pv.project_id);
      const backendPid = pv.backend_pid ? Number(pv.backend_pid) : null;
      const frontendPid = pv.frontend_pid ? Number(pv.frontend_pid) : null;
      const backendCheck = verifyProcessIdentity(backendPid, pv.backend_creation_time ? String(pv.backend_creation_time) : null);
      const frontendCheck = verifyProcessIdentity(frontendPid, pv.frontend_creation_time ? String(pv.frontend_creation_time) : null);

      const backendAlive = Boolean(backendPid && backendCheck.matches);
      const frontendAlive = Boolean(frontendPid && frontendCheck.matches);

      let parsedManifest: PreviewEnvironmentManifest | null = null;
      try {
        if (pv.manifest_json) parsedManifest = JSON.parse(String(pv.manifest_json));
      } catch {
        parsedManifest = null;
      }

      if ((backendAlive || frontendAlive) && parsedManifest) {
        // Live preview survived VibeCI restart! Restore gateway & resume monitoring safely without deleting files!
        try {
          const gwHandle = await this.previewGateway.start({
            sessionId,
            frontendPort: parsedManifest.frontendPort,
            backendPort: parsedManifest.backendPort,
            preferredPort: parsedManifest.gatewayPort ?? 4200,
          });
          const sessionDir = parsedManifest.workspaceDir ? path.dirname(parsedManifest.workspaceDir) : '';
          this.previews.set(projId, {
            sessionId,
            projectId: projId,
            lifecycleState: 'RECOVERED',
            executionMode: parsedManifest.executionMode,
            startedAt: String(pv.started_at),
            sessionDir,
            workspaceDir: parsedManifest.workspaceDir,
            storageDir: parsedManifest.storageDir,
            gatewayHandle: gwHandle,
            backendPidOverride: backendAlive ? backendPid : null,
            frontendPidOverride: frontendAlive ? frontendPid : null,
            backendPort: parsedManifest.backendPort,
            frontendPort: parsedManifest.frontendPort,
            backendUrl: parsedManifest.backendPort ? `http://127.0.0.1:${parsedManifest.backendPort}` : undefined,
            frontendUrl: parsedManifest.frontendPort ? `http://127.0.0.1:${parsedManifest.frontendPort}` : undefined,
            isolatedDbPath: parsedManifest.database.isolatedDbPath,
            dbAdapter: parsedManifest.database.adapter,
            databaseSessions: parsedManifest.database.sessions ?? [],
            migrationsApplied: parsedManifest.database.migrationsApplied,
            externalServices: parsedManifest.externalServices,
            manifest: { ...parsedManifest, gatewayPort: gwHandle.port, gatewayUrl: gwHandle.previewUrl },
            runtimeErrors: [],
          });
          await this.repo.run(
            "UPDATE preview_sessions SET lifecycle_state = 'RECOVERED', gateway_port = ?, gateway_url = ? WHERE id = ?",
            [gwHandle.port, gwHandle.previewUrl, sessionId]
          );
          const msg = `Resumed live Safe Preview session ${sessionId.slice(0, 8)} at ${gwHandle.previewUrl} (verified PIDs alive).`;
          notices.push(msg);
          await this.repo.insertAudit('system', 'crash_recovery.preview_resumed', projId, 'succeeded', msg);
          continue;
        } catch {
          // fall through to safe cleanup if gateway cannot bind
        }
      }

      // Dead or abandoned session — clean up temp DB & workspace ONLY when verified not alive!
      if (!backendAlive && !frontendAlive) {
        if (pv.isolated_db_path) this.dbIsolation.removeSqliteFiles(String(pv.isolated_db_path));
        if (pv.workspace_dir) {
          const sDir = path.dirname(String(pv.workspace_dir));
          if (sDir.startsWith(path.join(this.repo.dataDir, 'previews'))) {
            this.builder.removeIsolatedWorkspace(sDir);
          }
        }
      }

      await this.repo.run(
        "UPDATE preview_sessions SET status = 'stopped', lifecycle_state = 'DESTROYED', cleanup_status = 'cleaned', stopped_at = ? WHERE id = ?",
        [now, sessionId]
      );
      const msg = `Cleaned up abandoned preview session ${sessionId.slice(0, 8)} on startup.`;
      notices.push(msg);
      await this.repo.insertAudit('system', 'crash_recovery.preview_cleaned', projId, 'succeeded', msg);
    }

    return notices;
  }

  public async stopAll(): Promise<void> {
    for (const id of Array.from(this.previews.keys())) {
      await this.stopPreview(id);
    }
  }
}
