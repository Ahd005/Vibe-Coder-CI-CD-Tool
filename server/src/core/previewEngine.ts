import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ExecutionMode, PreviewHealth } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager, ManagedProcessHandle } from './processManager.js';
import { findFreePort } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';

interface ActivePreview {
  sessionId: string;
  projectId: string;
  executionMode: ExecutionMode;
  startedAt: string;
  backendHandle?: ManagedProcessHandle;
  frontendHandle?: ManagedProcessHandle;
  backendUrl?: string;
  frontendUrl?: string;
  isolatedDbPath?: string;
  usesExternalDb: boolean;
  externalDbNames: string[];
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
      body: body.slice(0, 600),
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

export class PreviewEngine {
  private readonly previews = new Map<string, ActivePreview>();

  constructor(
    private readonly repo: VibeRepository,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly diagnostics: DiagnosticEngine
  ) {}

  public async startPreview(projectId: string): Promise<PreviewHealth> {
    const project = await this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    this.permissions.validateExecutionMode(project.executionMode, this.processManager.sandboxAvailable);

    const analysis = project.analysis ?? (await this.projects.reanalyseProject(projectId)).analysis!;
    await this.stopPreview(projectId);

    // Database-specific isolation strategy (honest adapter model!)
    const usesSqlite = analysis.databases.includes('SQLite');
    const externalDbs = analysis.databases.filter((d) => d !== 'SQLite');
    const usesExternalDb = externalDbs.length > 0;

    let isolatedDbPath: string | undefined;
    if (usesSqlite) {
      const previewDir = path.join(this.repo.dataDir, 'previews', projectId);
      fs.mkdirSync(previewDir, { recursive: true });
      isolatedDbPath = path.join(previewDir, `isolated-${Date.now()}.sqlite`);
    }

    const backendCmd = analysis.detectedCommands.find((c) => c.stageType === 'start_backend');
    const frontendCmd = analysis.detectedCommands.find((c) => c.stageType === 'start_frontend');

    if (!backendCmd && !frontendCmd) {
      throw new Error('No runnable start/dev script detected for this project. Add a "start" or "dev" script to package.json.');
    }

    const sessionId = crypto.randomUUID();
    const runtimeErrors: ActivePreview['runtimeErrors'] = [];
    const active: ActivePreview = {
      sessionId,
      projectId,
      executionMode: project.executionMode,
      startedAt: new Date().toISOString(),
      isolatedDbPath,
      usesExternalDb,
      externalDbNames: externalDbs,
      runtimeErrors,
    };

    let backendPort: number | null = null;
    if (backendCmd) {
      backendPort = await findFreePort(4500);
      active.backendUrl = `http://127.0.0.1:${backendPort}`;
      const dbEnv: Record<string, string | undefined> = isolatedDbPath
        ? {
            DATABASE_URL: `sqlite://${isolatedDbPath}`,
            SQLITE_DB_PATH: isolatedDbPath,
            DB_PATH: isolatedDbPath,
          }
        : {};

      active.backendHandle = this.processManager.startManagedProcess({
        id: `preview-backend-${projectId}`,
        command: backendCmd.command,
        args: backendCmd.args,
        cwd: backendCmd.cwd,
        env: {
          PORT: String(backendPort),
          HOST: '127.0.0.1',
          NODE_ENV: 'test',
          VIBECI_PREVIEW: '1',
          ...dbEnv,
        },
        onLog: (line, isErr) => {
          if (isErr || /\b(error|exception|econnrefused|sqlite_error)\b/i.test(line)) {
            runtimeErrors.push({
              timestamp: new Date().toISOString(),
              source: /sqlite|database|db|postgres|mysql|mongo|redis/i.test(line) ? 'database' : 'backend',
              message: line,
            });
            if (runtimeErrors.length > 60) runtimeErrors.shift();
          }
        },
      });
    }

    if (frontendCmd) {
      const frontendPort = await findFreePort(backendPort ? backendPort + 1 : 4600);
      active.frontendUrl = `http://127.0.0.1:${frontendPort}`;
      const args =
        frontendCmd.command.includes('npm') && frontendCmd.args.includes('dev')
          ? [...frontendCmd.args, '--', '--port', String(frontendPort), '--host', '127.0.0.1']
          : frontendCmd.args;
      active.frontendHandle = this.processManager.startManagedProcess({
        id: `preview-frontend-${projectId}`,
        command: frontendCmd.command,
        args,
        cwd: frontendCmd.cwd,
        env: {
          PORT: String(frontendPort),
          VITE_API_URL: active.backendUrl ?? '',
          NEXT_PUBLIC_API_URL: active.backendUrl ?? '',
          API_URL: active.backendUrl ?? '',
          VIBECI_PREVIEW: '1',
        },
        onLog: (line, isErr) => {
          if (isErr || /\b(error|failed|uncaught)\b/i.test(line)) {
            runtimeErrors.push({
              timestamp: new Date().toISOString(),
              source: 'frontend',
              message: line,
            });
            if (runtimeErrors.length > 60) runtimeErrors.shift();
          }
        },
      });
    } else if (active.backendUrl) {
      active.frontendUrl = active.backendUrl;
    }

    this.previews.set(projectId, active);

    await this.repo.run(
      `INSERT INTO preview_sessions (id, project_id, status, execution_mode, frontend_url, backend_url,
        frontend_pid, backend_pid, frontend_creation_time, backend_creation_time, isolated_db_path, started_at)
       VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        projectId,
        project.executionMode,
        active.frontendUrl ?? null,
        active.backendUrl ?? null,
        active.frontendHandle?.pid ?? null,
        active.backendHandle?.pid ?? null,
        active.frontendHandle?.creationTime ?? null,
        active.backendHandle?.creationTime ?? null,
        isolatedDbPath ?? null,
        active.startedAt,
      ]
    );

    const targetToWait = active.backendUrl ?? active.frontendUrl!;
    for (let i = 0; i < 16; i++) {
      const check = await probeUrl(targetToWait, 800);
      if (check.status !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    await this.repo.insertAudit(
      'user',
      'preview.start',
      projectId,
      'succeeded',
      `Live preview started (mode=${project.executionMode}, URL=${active.frontendUrl}, isolatedSqlite=${isolatedDbPath ?? 'none'})`
    );

    return await this.inspectPreview(projectId);
  }

  public async inspectPreview(projectId: string): Promise<PreviewHealth> {
    const project = await this.projects.getProject(projectId);
    const active = this.previews.get(projectId);
    if (!active) {
      return {
        projectId,
        running: false,
        executionMode: project?.executionMode ?? 'trusted_local',
        sandboxAvailable: this.processManager.sandboxAvailable,
        frontendStatus: 'not_configured',
        backendStatus: 'not_configured',
        apiStatus: 'unknown',
        databaseStatus: 'not_used',
        databaseNote: 'Preview is stopped.',
        processStatus: 'stopped',
        checkedEndpoints: [],
        runtimeErrors: [],
        recentLogs: [],
      };
    }

    const checkedEndpoints: PreviewHealth['checkedEndpoints'] = [];
    let frontendStatus: PreviewHealth['frontendStatus'] = active.frontendUrl ? 'down' : 'not_configured';
    let backendStatus: PreviewHealth['backendStatus'] = active.backendUrl ? 'down' : 'not_configured';
    let apiStatus: PreviewHealth['apiStatus'] = 'unknown';

    let databaseStatus: PreviewHealth['databaseStatus'] = active.usesExternalDb
      ? 'unconfigured_external'
      : active.isolatedDbPath && fs.existsSync(active.isolatedDbPath)
      ? 'isolated_ready'
      : 'not_used';
    let databaseNote = active.usesExternalDb
      ? `External database(s) detected (${active.externalDbNames.join(', ')}). Database isolation is incomplete until a dedicated test database or Docker container is configured — production DB is never used.`
      : active.isolatedDbPath
      ? 'Isolated temporary SQLite database active (will be removed when preview stops).'
      : 'No database detected for this project.';

    const backendAlive = active.backendHandle ? active.backendHandle.isRunning() : true;
    const frontendAlive = active.frontendHandle ? active.frontendHandle.isRunning() : true;
    const processStatus: PreviewHealth['processStatus'] = backendAlive && frontendAlive ? 'running' : 'crashed';

    if (active.frontendUrl) {
      const rootProbe = await probeUrl(active.frontendUrl);
      checkedEndpoints.push({
        url: rootProbe.url,
        status: rootProbe.status,
        ok: rootProbe.ok,
        latencyMs: rootProbe.latencyMs,
        error: rootProbe.error,
      });
      frontendStatus = rootProbe.ok ? 'up' : 'down';
    }

    if (active.backendUrl) {
      const candidatePaths = new Set<string>(['/api/health', '/health']);
      for (const r of project?.analysis?.apiRoutes ?? []) {
        if ((r.method === 'GET' || r.method === 'HTTP') && !r.path.includes(':')) {
          candidatePaths.add(r.path);
        }
      }

      let anyApiUp = false;
      let anyApiServerError = false;
      for (const p of Array.from(candidatePaths).slice(0, 8)) {
        const url = `${active.backendUrl}${p.startsWith('/') ? p : '/' + p}`;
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
          if (
            !active.usesExternalDb &&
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

    const recentLogs = [
      ...(active.backendHandle?.logs ?? []).map((l) => `[backend] ${l}`),
      ...(active.frontendHandle?.logs ?? []).map((l) => `[frontend] ${l}`),
    ].slice(-80);

    return {
      projectId,
      running: true,
      executionMode: active.executionMode,
      sandboxAvailable: this.processManager.sandboxAvailable,
      startedAt: active.startedAt,
      frontendUrl: active.frontendUrl ?? null,
      backendUrl: active.backendUrl ?? null,
      backendPid: active.backendHandle?.pid ?? null,
      frontendPid: active.frontendHandle?.pid ?? null,
      frontendStatus,
      backendStatus,
      apiStatus,
      databaseStatus,
      databaseNote,
      processStatus,
      isolatedDbPath: active.isolatedDbPath ?? null,
      checkedEndpoints,
      runtimeErrors: active.runtimeErrors.slice(-30),
      recentLogs,
    };
  }

  public async stopPreview(projectId: string): Promise<void> {
    const active = this.previews.get(projectId);
    if (!active) return;
    if (active.backendHandle) await active.backendHandle.stop();
    if (active.frontendHandle) await active.frontendHandle.stop();

    // Verify processes are actually stopped before deleting temporary SQLite database
    const stillRunning =
      (active.backendHandle && active.backendHandle.isRunning()) ||
      (active.frontendHandle && active.frontendHandle.isRunning());

    if (!stillRunning && active.isolatedDbPath && fs.existsSync(active.isolatedDbPath)) {
      for (const suffix of ['', '-wal', '-shm']) {
        const f = active.isolatedDbPath + suffix;
        if (fs.existsSync(f)) {
          try {
            fs.unlinkSync(f);
          } catch {
            // ignore Windows file lock
          }
        }
      }
    }

    await this.repo.run("UPDATE preview_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?", [
      new Date().toISOString(),
      active.sessionId,
    ]);
    this.previews.delete(projectId);
    await this.repo.insertAudit('user', 'preview.stop', projectId, 'succeeded', 'Live preview stopped and temp SQLite DB cleaned up');
  }

  public async stopAll(): Promise<void> {
    for (const id of Array.from(this.previews.keys())) {
      await this.stopPreview(id);
    }
  }
}
