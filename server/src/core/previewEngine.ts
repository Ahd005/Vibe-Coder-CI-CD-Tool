import fs from 'node:fs';
import path from 'node:path';
import type { PreviewHealth } from '../types.js';
import type { VibeDatabase } from '../db/database.js';
import type { ProcessManager, ManagedProcessHandle } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';
import { findFreePort } from './processManager.js';

interface ActivePreview {
  projectId: string;
  startedAt: string;
  backendHandle?: ManagedProcessHandle;
  frontendHandle?: ManagedProcessHandle;
  backendUrl?: string;
  frontendUrl?: string;
  isolatedDbPath: string;
  runtimeErrors: Array<{ timestamp: string; source: 'frontend' | 'backend' | 'api' | 'database'; message: string }>;
}

async function probeUrl(url: string, timeoutMs = 4000): Promise<{ url: string; status: number | null; ok: boolean; latencyMs: number; body?: string; error?: string }> {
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
    private readonly db: VibeDatabase,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly diagnostics: DiagnosticEngine
  ) {}

  public async startPreview(projectId: string): Promise<PreviewHealth> {
    const project = this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const analysis = project.analysis ?? (await this.projects.reanalyseProject(projectId)).analysis!;

    // Stop any previous preview for this project first
    await this.stopPreview(projectId);

    // Prepare isolated test SQLite database directory — NEVER points to production DB!
    const previewDir = path.join(this.db.dataDir, 'previews', projectId);
    fs.mkdirSync(previewDir, { recursive: true });
    const isolatedDbPath = path.join(previewDir, 'isolated-test.sqlite');
    if (fs.existsSync(isolatedDbPath)) {
      try {
        fs.unlinkSync(isolatedDbPath);
      } catch {
        // ignore if locked
      }
    }

    const backendCmd = analysis.detectedCommands.find((c) => c.stageType === 'start_backend');
    const frontendCmd = analysis.detectedCommands.find((c) => c.stageType === 'start_frontend');

    if (!backendCmd && !frontendCmd) {
      throw new Error(
        'No runnable start/dev script detected for this project. Add a "start" or "dev" script to package.json.'
      );
    }

    const runtimeErrors: ActivePreview['runtimeErrors'] = [];
    const active: ActivePreview = {
      projectId,
      startedAt: new Date().toISOString(),
      isolatedDbPath,
      runtimeErrors,
    };

    let backendPort: number | null = null;
    if (backendCmd) {
      backendPort = await findFreePort(4500);
      active.backendUrl = `http://127.0.0.1:${backendPort}`;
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
          DATABASE_URL: `sqlite://${isolatedDbPath}`,
          SQLITE_DB_PATH: isolatedDbPath,
          DB_PATH: isolatedDbPath,
        },
        onLog: (line, isErr) => {
          if (isErr || /\b(error|exception|econnrefused|sqlite_error)\b/i.test(line)) {
            runtimeErrors.push({
              timestamp: new Date().toISOString(),
              source: /sqlite|database|db/i.test(line) ? 'database' : 'backend',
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
      // Full-stack server serves both frontend HTML and backend APIs on the same port
      active.frontendUrl = active.backendUrl;
    }

    this.previews.set(projectId, active);

    // Wait up to 8 seconds for the server(s) to become reachable
    const targetToWait = active.backendUrl ?? active.frontendUrl!;
    for (let i = 0; i < 16; i++) {
      const check = await probeUrl(targetToWait, 800);
      if (check.status !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    this.db.insertAudit(
      'user',
      'preview.start',
      projectId,
      'succeeded',
      `Live preview started (URL: ${active.frontendUrl}, isolated DB: ${isolatedDbPath})`
    );

    return await this.inspectPreview(projectId);
  }

  public async inspectPreview(projectId: string): Promise<PreviewHealth> {
    const active = this.previews.get(projectId);
    if (!active) {
      return {
        projectId,
        running: false,
        frontendStatus: 'not_configured',
        backendStatus: 'not_configured',
        apiStatus: 'unknown',
        databaseStatus: 'not_used',
        checkedEndpoints: [],
        runtimeErrors: [],
        recentLogs: [],
      };
    }

    const project = this.projects.getProject(projectId);
    const checkedEndpoints: PreviewHealth['checkedEndpoints'] = [];
    let frontendStatus: PreviewHealth['frontendStatus'] = active.frontendUrl ? 'down' : 'not_configured';
    let backendStatus: PreviewHealth['backendStatus'] = active.backendUrl ? 'down' : 'not_configured';
    let apiStatus: PreviewHealth['apiStatus'] = 'unknown';
    let databaseStatus: PreviewHealth['databaseStatus'] = fs.existsSync(active.isolatedDbPath)
      ? 'isolated_ready'
      : 'not_used';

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
      // Probe common health routes plus detected GET API routes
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
          if (res.body && /"db"\s*:\s*"?(ok|connected|healthy)"?|"database"\s*:\s*"?(ok|connected|healthy)"?/i.test(res.body)) {
            databaseStatus = 'connected';
          }
        } else if (res.status !== null && res.status >= 500) {
          anyApiServerError = true;
          backendStatus = 'up';
          this.diagnostics.recordRuntimeIssue({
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

    if (fs.existsSync(active.isolatedDbPath) && databaseStatus === 'not_used') {
      databaseStatus = 'isolated_ready';
    }

    const recentLogs = [
      ...(active.backendHandle?.logs ?? []).map((l) => `[backend] ${l}`),
      ...(active.frontendHandle?.logs ?? []).map((l) => `[frontend] ${l}`),
    ].slice(-80);

    return {
      projectId,
      running: true,
      startedAt: active.startedAt,
      frontendUrl: active.frontendUrl ?? null,
      backendUrl: active.backendUrl ?? null,
      frontendStatus,
      backendStatus,
      apiStatus,
      databaseStatus,
      isolatedDbPath: active.isolatedDbPath,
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
    this.previews.delete(projectId);
    this.db.insertAudit('user', 'preview.stop', projectId, 'succeeded', 'Live preview stopped');
  }

  public async stopAll(): Promise<void> {
    for (const id of Array.from(this.previews.keys())) {
      await this.stopPreview(id);
    }
  }
}
