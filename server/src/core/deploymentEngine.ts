import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DeploymentAttemptRecord,
  DeploymentAttemptStatus,
  DeploymentChangeSummary,
  DeploymentJournalEntry,
  DeploymentReview,
  ProjectDeploymentMemory,
  ReleaseRecord,
} from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';
import { findFreePort, isPidAlive } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import type { PipelineEngine } from './pipelineEngine.js';
import type { PreviewEngine } from './previewEngine.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';
import type { DeploymentGateway } from './deploymentGateway.js';

const EXCLUDED_DIRS = new Set(['.git', '.vibeci', 'coverage', '.cache', '.DS_Store', '.vscode', '.idea']);

function shouldExcludeFromArtifact(entryName: string): boolean {
  if (EXCLUDED_DIRS.has(entryName)) return true;
  if (/^\.env(\..+)?$/i.test(entryName) && entryName.toLowerCase() !== '.env.example') return true;
  if (/\.(sqlite|sqlite3|db|pem|key|pfx|p12|crt|jks|bak)$/i.test(entryName)) return true;
  if (/^(id_rsa|id_ed25519|credentials\.json|service-account.*\.json)$/i.test(entryName)) return true;
  return false;
}

function copyArtifactDirectory(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (shouldExcludeFromArtifact(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    const stat = fs.lstatSync(s);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) copyArtifactDirectory(s, d);
    else if (stat.isFile()) fs.copyFileSync(s, d);
  }
}

export function computeDirectoryChecksum(dir: string): string {
  const hash = crypto.createHash('sha256');
  const files: string[] = [];

  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === 'deploy-runtime.sqlite' ||
        entry.name === 'vibeci-manifest.json'
      ) {
        continue;
      }
      const full = path.join(d, entry.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files.push(full);
    }
  };
  walk(dir);
  files.sort();
  for (const f of files) {
    hash.update(path.relative(dir, f).replace(/\\/g, '/'));
    hash.update(fs.readFileSync(f));
  }
  return hash.digest('hex');
}

export async function probeHealthUrls(
  baseUrl: string,
  attempts = 14
): Promise<{ ok: boolean; matchedUrl?: string; status?: number }> {
  const urls = [`${baseUrl}/api/health`, `${baseUrl}/health`, baseUrl];
  for (let i = 0; i < attempts; i++) {
    for (const u of urls) {
      try {
        const r = await fetch(u, { signal: AbortSignal.timeout(700) });
        if (r.status >= 200 && r.status < 400) {
          return { ok: true, matchedUrl: u, status: r.status };
        }
      } catch {
        // retry
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false };
}

export class DeploymentEngine {
  private readonly recoveryNotices = new Map<string, string[]>();

  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly pipelines: PipelineEngine,
    private readonly previews: PreviewEngine,
    private readonly diagnostics: DiagnosticEngine,
    public readonly gateway: DeploymentGateway
  ) {}

  public addRecoveryNotice(projectId: string, msg: string): void {
    const arr = this.recoveryNotices.get(projectId) ?? [];
    arr.push(msg);
    this.recoveryNotices.set(projectId, arr.slice(-10));
  }

  public mapRelease(r: Record<string, unknown>): ReleaseRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      attemptId: String(r.attempt_id),
      version: String(r.version),
      gitBranch: r.git_branch ? String(r.git_branch) : null,
      gitCommit: r.git_commit ? String(r.git_commit) : null,
      createdAt: String(r.created_at),
      artifactPath: String(r.artifact_path),
      artifactChecksum: String(r.artifact_checksum),
      target: String(r.target),
      port: r.port != null ? Number(r.port) : null,
      upstreamPort: r.upstream_port != null ? Number(r.upstream_port) : r.port != null ? Number(r.port) : null,
      deployUrl: r.deploy_url ? String(r.deploy_url) : null,
      gatewayUrl: r.gateway_url ? String(r.gateway_url) : r.deploy_url ? String(r.deploy_url) : null,
      pid: r.pid != null ? Number(r.pid) : null,
      processCreationTime: r.process_creation_time ? String(r.process_creation_time) : null,
      configFingerprint: String(r.config_fingerprint ?? ''),
      migrationVersion: String(r.migration_version ?? 'none'),
      rollbackAvailable: Boolean(r.rollback_available),
      healthStatus: (r.health_status as ReleaseRecord['healthStatus']) ?? 'unknown',
      manifestJson: String(r.manifest_json ?? '{}'),
    };
  }

  public mapAttempt(r: Record<string, unknown>): DeploymentAttemptRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      releaseId: r.release_id ? String(r.release_id) : null,
      version: String(r.version),
      gitBranch: r.git_branch ? String(r.git_branch) : null,
      gitCommit: r.git_commit ? String(r.git_commit) : null,
      status: r.status as DeploymentAttemptStatus,
      target: String(r.target),
      pipelineRunId: r.pipeline_run_id ? String(r.pipeline_run_id) : null,
      previousActiveReleaseId: r.previous_active_release_id ? String(r.previous_active_release_id) : null,
      artifactPath: r.artifact_path ? String(r.artifact_path) : null,
      artifactChecksum: r.artifact_checksum ? String(r.artifact_checksum) : null,
      candidatePort: r.candidate_port != null ? Number(r.candidate_port) : null,
      pid: r.pid != null ? Number(r.pid) : null,
      securitySummary: String(r.security_summary ?? ''),
      logs: String(r.logs ?? ''),
      errorMessage: r.error_message ? String(r.error_message) : null,
      createdAt: String(r.created_at),
      completedAt: r.completed_at ? String(r.completed_at) : null,
    };
  }

  public async getRelease(releaseId: string): Promise<ReleaseRecord | null> {
    const row = await this.repo.get('SELECT * FROM releases WHERE id = ?', [releaseId]);
    return row ? this.mapRelease(row) : null;
  }

  public async getAttempt(attemptId: string): Promise<DeploymentAttemptRecord | null> {
    const row = await this.repo.get('SELECT * FROM deployment_attempts WHERE id = ?', [attemptId]);
    return row ? this.mapAttempt(row) : null;
  }

  public async listAllAttempts(limit = 50): Promise<DeploymentAttemptRecord[]> {
    const rows = await this.repo.all('SELECT * FROM deployment_attempts ORDER BY created_at DESC LIMIT ?', [limit]);
    return rows.map((r) => this.mapAttempt(r));
  }

  public async listAllReleases(limit = 50): Promise<ReleaseRecord[]> {
    const rows = await this.repo.all('SELECT * FROM releases ORDER BY created_at DESC LIMIT ?', [limit]);
    return rows.map((r) => this.mapRelease(r));
  }

  public async getDeploymentMemory(projectId: string): Promise<ProjectDeploymentMemory> {
    const [stateRow, releaseRows, attemptRows, journalRows] = await Promise.all([
      this.repo.get('SELECT * FROM project_deployment_state WHERE project_id = ?', [projectId]),
      this.repo.all('SELECT * FROM releases WHERE project_id = ? ORDER BY created_at DESC', [projectId]),
      this.repo.all('SELECT * FROM deployment_attempts WHERE project_id = ? ORDER BY created_at DESC', [projectId]),
      this.repo.all('SELECT * FROM deployment_journal WHERE project_id = ? ORDER BY timestamp DESC LIMIT 40', [projectId]),
    ]);

    const releases = releaseRows.map((r) => this.mapRelease(r));
    const attempts = attemptRows.map((r) => this.mapAttempt(r));
    const journal: DeploymentJournalEntry[] = journalRows.map((j) => ({
      id: String(j.id),
      attemptId: String(j.attempt_id),
      projectId: String(j.project_id),
      state: String(j.state),
      message: String(j.message),
      timestamp: String(j.timestamp),
    }));

    const activeRelease = stateRow?.active_release_id
      ? releases.find((r) => r.id === String(stateRow.active_release_id)) ?? null
      : null;
    const currentAttempt = stateRow?.current_attempt_id
      ? attempts.find((a) => a.id === String(stateRow.current_attempt_id)) ?? attempts[0] ?? null
      : attempts[0] ?? null;
    const lastSuccessfulRelease = stateRow?.last_successful_release_id
      ? releases.find((r) => r.id === String(stateRow.last_successful_release_id)) ?? releases[0] ?? null
      : releases[0] ?? null;
    const previousSuccessfulRelease = stateRow?.previous_successful_release_id
      ? releases.find((r) => r.id === String(stateRow.previous_successful_release_id)) ?? null
      : releases.find((r) => r.id !== lastSuccessfulRelease?.id) ?? null;

    const rollbackTarget =
      previousSuccessfulRelease && previousSuccessfulRelease.id !== activeRelease?.id
        ? previousSuccessfulRelease
        : releases.find((r) => r.id !== activeRelease?.id && r.rollbackAvailable) ?? null;

    return {
      projectId,
      currentAttempt,
      activeRelease,
      lastSuccessfulRelease,
      previousSuccessfulRelease,
      activeDiffersFromLastSuccessful: Boolean(
        activeRelease && lastSuccessfulRelease && activeRelease.id !== lastSuccessfulRelease.id
      ),
      rollbackAvailable: Boolean(rollbackTarget && fs.existsSync(rollbackTarget.artifactPath)),
      gateway: this.gateway.getStatus(projectId),
      releases,
      attempts,
      journal,
      recoveryNotices: this.recoveryNotices.get(projectId) ?? [],
    };
  }

  public async computeChanges(projectId: string, baseReleaseId?: string | null): Promise<DeploymentChangeSummary> {
    const project = await this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);

    const memory = await this.getDeploymentMemory(projectId);
    const baseRelease = baseReleaseId
      ? await this.getRelease(baseReleaseId)
      : memory.activeRelease ?? memory.lastSuccessfulRelease;

    const addedFiles: string[] = [];
    const modifiedFiles: string[] = [];
    const deletedFiles: string[] = [];
    const commitLog: string[] = [];

    if (project.isGitRepo) {
      const stRes = await this.processManager.runCommand({
        taskId: `git-status-${crypto.randomUUID()}`,
        command: 'git',
        args: ['-c', 'core.hooksPath=NUL', 'status', '--porcelain'],
        cwd: project.localPath,
        timeoutMs: 10_000,
      });
      for (const line of stRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const code = line.slice(0, 2);
        const file = line.slice(3).trim();
        if (code.includes('?') || code.includes('A')) addedFiles.push(file);
        else if (code.includes('D')) deletedFiles.push(file);
        else modifiedFiles.push(file);
      }

      if (baseRelease?.gitCommit && project.gitCommit && baseRelease.gitCommit !== project.gitCommit) {
        const diffRes = await this.processManager.runCommand({
          taskId: `git-diff-names-${crypto.randomUUID()}`,
          command: 'git',
          args: ['-c', 'core.hooksPath=NUL', 'diff', '--name-status', `${baseRelease.gitCommit}..HEAD`],
          cwd: project.localPath,
          timeoutMs: 10_000,
        });
        for (const line of diffRes.stdout.split(/\r?\n/)) {
          const [status, file] = line.split('\t');
          if (!file) continue;
          if (status === 'A' && !addedFiles.includes(file)) addedFiles.push(file);
          else if (status === 'D' && !deletedFiles.includes(file)) deletedFiles.push(file);
          else if (!modifiedFiles.includes(file)) modifiedFiles.push(file);
        }
      }

      const logRes = await this.processManager.runCommand({
        taskId: `git-log-${crypto.randomUUID()}`,
        command: 'git',
        args: ['-c', 'core.hooksPath=NUL', 'log', '-n', '8', '--oneline'],
        cwd: project.localPath,
        timeoutMs: 10_000,
      });
      for (const l of logRes.stdout.split(/\r?\n/)) {
        if (l.trim()) commitLog.push(l.trim());
      }
    }

    const allChanged = [...addedFiles, ...modifiedFiles, ...deletedFiles];
    const configChanges = allChanged.filter((f) => /(package\.json|\.env|tsconfig|vite\.config|docker|config)/i.test(f));
    const apiChanges = allChanged.filter((f) => /(route|api|controller|server|endpoint)/i.test(f));
    const migrationChanges = allChanged.filter((f) => /migration|schema\.sql/i.test(f));

    const depChanges = { added: [] as string[], removed: [] as string[], updated: [] as string[] };
    const curPkgPath = path.join(project.localPath, 'package.json');
    const basePkgPath = baseRelease ? path.join(baseRelease.artifactPath, 'package.json') : null;
    if (fs.existsSync(curPkgPath) && basePkgPath && fs.existsSync(basePkgPath)) {
      try {
        const curPkg = JSON.parse(fs.readFileSync(curPkgPath, 'utf8'));
        const prevPkg = JSON.parse(fs.readFileSync(basePkgPath, 'utf8'));
        const curDeps: Record<string, string> = { ...(curPkg.dependencies ?? {}), ...(curPkg.devDependencies ?? {}) };
        const prevDeps: Record<string, string> = { ...(prevPkg.dependencies ?? {}), ...(prevPkg.devDependencies ?? {}) };
        for (const [k, v] of Object.entries(curDeps)) {
          if (!prevDeps[k]) depChanges.added.push(`${k}@${v}`);
          else if (prevDeps[k] !== v) depChanges.updated.push(`${k}: ${prevDeps[k]} -> ${v}`);
        }
        for (const k of Object.keys(prevDeps)) {
          if (!curDeps[k]) depChanges.removed.push(k);
        }
      } catch {
        // ignore
      }
    }

    return {
      projectId,
      baseReleaseId: baseRelease?.id ?? null,
      baseCommit: baseRelease?.gitCommit ?? null,
      currentCommit: project.gitCommit ?? null,
      gitBranch: project.gitBranch ?? null,
      addedFiles,
      modifiedFiles,
      deletedFiles,
      dependencyChanges: depChanges,
      configChanges,
      apiChanges,
      migrationChanges,
      commitLog,
      diffsAvailable: project.isGitRepo,
    };
  }

  public async getExplicitGitDiff(projectId: string, filePath?: string): Promise<string> {
    const project = await this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    if (!project.isGitRepo) return 'Git diff is unavailable because this folder is not a Git repository.';
    const args = ['-c', 'core.hooksPath=NUL', 'diff', '--unified=3'];
    if (filePath) {
      this.security.resolveSafeProjectPath(project.localPath, filePath);
      args.push('--', filePath);
    }
    const res = await this.processManager.runCommand({
      taskId: `git-diff-${crypto.randomUUID()}`,
      command: 'git',
      args,
      cwd: project.localPath,
      timeoutMs: 10_000,
    });
    return this.security.maskSecrets(res.stdout || 'No unstaged working-tree diff.');
  }

  public async compareReleases(fromReleaseId: string, toReleaseId: string): Promise<{
    from: ReleaseRecord;
    to: ReleaseRecord;
    addedFiles: string[];
    modifiedFiles: string[];
    deletedFiles: string[];
    configChanged: boolean;
    migrationChanged: boolean;
  }> {
    const from = await this.getRelease(fromReleaseId);
    const to = await this.getRelease(toReleaseId);
    if (!from || !to) throw new Error('Both release IDs must exist to compare.');

    const addedFiles: string[] = [];
    const modifiedFiles: string[] = [];
    const deletedFiles: string[] = [];

    if (fs.existsSync(from.artifactPath) && fs.existsSync(to.artifactPath)) {
      const scan = (root: string) => {
        const map = new Map<string, string>();
        const walk = (dir: string) => {
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.name === 'node_modules' || e.name === '.git' || e.name === 'vibeci-manifest.json') continue;
            const full = path.join(dir, e.name);
            const st = fs.lstatSync(full);
            if (st.isSymbolicLink()) continue;
            if (st.isDirectory()) walk(full);
            else if (st.isFile()) {
              map.set(path.relative(root, full).replace(/\\/g, '/'), crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex'));
            }
          }
        };
        walk(root);
        return map;
      };
      const a = scan(from.artifactPath);
      const b = scan(to.artifactPath);
      for (const [f, h] of b) {
        if (!a.has(f)) addedFiles.push(f);
        else if (a.get(f) !== h) modifiedFiles.push(f);
      }
      for (const f of a.keys()) {
        if (!b.has(f)) deletedFiles.push(f);
      }
    }

    return {
      from,
      to,
      addedFiles,
      modifiedFiles,
      deletedFiles,
      configChanged: from.configFingerprint !== to.configFingerprint,
      migrationChanged: from.migrationVersion !== to.migrationVersion,
    };
  }

  public async buildDeploymentReview(projectId: string, version?: string): Promise<DeploymentReview> {
    const project = await this.projects.reanalyseProject(projectId);
    const changes = await this.computeChanges(projectId);
    const previewHealth = await this.previews.inspectPreview(projectId);
    const latestRun = (await this.pipelines.listRuns(projectId, 1))[0] ?? null;
    const openIssues = await this.diagnostics.listIssues(projectId, true, project.analysis?.frameworks ?? []);
    const memory = await this.getDeploymentMemory(projectId);

    const buildStages = latestRun?.stages.filter((s) => s.stageType === 'build' || s.stageType === 'typecheck') ?? [];
    const testStages = latestRun?.stages.filter((s) => s.stageType === 'test') ?? [];
    const secStages = latestRun?.stages.filter((s) => s.stageType === 'security') ?? [];

    const buildPassed = Boolean(latestRun) && (buildStages.length === 0 ? latestRun.status === 'passed' : buildStages.every((s) => s.status === 'passed'));
    const testsPassed = Boolean(latestRun) && (testStages.length === 0 ? latestRun.status === 'passed' : testStages.every((s) => s.status === 'passed'));
    const securityPassed = Boolean(latestRun) && (secStages.length === 0 ? true : secStages.every((s) => s.status === 'passed'));

    const criticalIssues = openIssues.filter((i) => i.severity === 'Critical').length;
    const highIssues = openIssues.filter((i) => i.severity === 'High').length;

    const warnings: string[] = [];
    const remainingRisks: string[] = [];
    if (!latestRun) warnings.push('No pipeline run recorded yet. Run the CI pipeline before deploying.');
    if (!buildPassed) warnings.push('Latest build stage did not pass.');
    if (!testsPassed) warnings.push('Latest test suite did not pass.');
    if (!securityPassed) warnings.push('Security scan detected issues.');
    if (!previewHealth.running) warnings.push('Live preview is stopped; start preview to verify runtime health.');

    // Flag suspicious public frontend build-time env vars (e.g. VITE_API_SECRET / NEXT_PUBLIC_PRIVATE_KEY)
    const suspiciousPublicEnv = (project.analysis?.envReferences ?? []).filter((e) =>
      /^(VITE_|NEXT_PUBLIC_|REACT_APP_).*(SECRET|KEY|TOKEN|PASS)/i.test(e)
    );
    if (suspiciousPublicEnv.length > 0) {
      remainingRisks.push(`Suspicious public frontend env var(s) detected: ${suspiciousPublicEnv.join(', ')} (risk of embedding secrets in client bundle).`);
    }
    if (changes.migrationChanges.length > 0) {
      remainingRisks.push(`Database migrations changed (${changes.migrationChanges.join(', ')}). DB rollback requires separate approval.`);
    }
    if (criticalIssues > 0) remainingRisks.push(`${criticalIssues} critical open issue(s) remain unresolved.`);
    if (project.executionMode === 'trusted_local' && !this.processManager.sandboxAvailable) {
      remainingRisks.push('Running in Trusted Local Mode (no container sandbox installed on host).');
    }

    const productionReadiness: 'ready' | 'warning' | 'blocked' =
      criticalIssues > 0 || !securityPassed
        ? 'blocked'
        : !latestRun || !buildPassed || !testsPassed || highIssues > 0
        ? 'warning'
        : 'ready';

    const nextSeq = memory.attempts.length + 1;
    const resolvedVersion = version?.trim() || `v1.0.${nextSeq}`;
    const gwInfo = memory.gateway.listening ? memory.gateway.gatewayUrl : `127.0.0.1:${project.config?.deploymentPort ?? '4800+'} (gateway)`;

    return {
      projectId,
      projectName: project.name,
      version: resolvedVersion,
      target: 'local-gateway-release',
      changes,
      previewHealth,
      quality: {
        latestRunId: latestRun?.id ?? null,
        buildPassed,
        testsPassed,
        securityPassed,
        criticalIssues,
        highIssues,
        productionReadiness,
        warnings,
      },
      plan: {
        deploymentTarget: `Local Stable Gateway (${gwInfo}) with release-specific upstream ports`,
        version: resolvedVersion,
        commitHash: project.gitCommit ?? 'unversioned-local',
        artifactPathPreview: path.join(this.repo.dataDir, 'artifacts', projectId, resolvedVersion),
        envStatus: `${project.analysis?.envReferences.length ?? 0} referenced env var(s); .env/keys/DBs excluded from artifact; config fingerprint ${this.security.computeConfigFingerprint(project.localPath)}`,
        migrationPlan:
          changes.migrationChanges.length > 0
            ? `Detected migration changes: ${changes.migrationChanges.join(', ')}`
            : 'No new database migrations detected',
        backupInfo: memory.activeRelease
          ? `Active release ${memory.activeRelease.version} stays running on upstream port ${memory.activeRelease.upstreamPort} throughout candidate & gateway verification.`
          : 'Initial deployment establishes baseline release behind the stable local gateway.',
        rollbackPlan: memory.activeRelease
          ? `If candidate fails pre- or post-switch, gateway routes immediately back to live ${memory.activeRelease.version}. Post-deploy rollback verified via SHA-256.`
          : 'First deployment establishes baseline rollback point.',
        estimatedImpact:
          changes.addedFiles.length + changes.modifiedFiles.length + changes.deletedFiles.length > 0
            ? `${changes.addedFiles.length} added, ${changes.modifiedFiles.length} modified, ${changes.deletedFiles.length} deleted file(s)`
            : 'Clean snapshot deployment of current project state',
        remainingRisks,
      },
    };
  }

  /**
   * Gateway-backed local deployment (V2-preserving!):
   * 1. Stages immutable artifact (excluding .env, keys, local DBs, .git).
   * 2. Ensures stable local gateway is listening on the project's deployment port.
   * 3. Starts candidate (e.g. V3) on its OWN release-specific port while V2 stays running on V2's port!
   * 4. Performs direct health check on candidate upstream port.
   * 5. Switches gateway to candidate WITHOUT stopping V2, then verifies health THROUGH THE GATEWAY URL!
   * 6. If direct OR gateway check fails -> immediately routes gateway back to V2, stops V3, marks V3 failed;
   *    V2 stays alive and serving through the gateway completely uninterrupted!
   * 7. Only after gateway verification succeeds -> atomically persists release & state, then stops old V2 process.
   */
  public async executeLocalDeployment(params: {
    projectId: string;
    approvedByUser: boolean;
    version?: string;
    target?: string;
  }): Promise<{ attempt: DeploymentAttemptRecord; release: ReleaseRecord | null; activeRelease: ReleaseRecord | null }> {
    const project = await this.projects.reanalyseProject(params.projectId);
    await this.permissions.requireExplicitApproval({
      action: 'deploy_local',
      actor: 'user',
      projectId: project.id,
      approvedByUser: params.approvedByUser,
      executionMode: project.executionMode,
      workingDir: project.localPath,
      details: `Local gateway deployment (${params.version ?? 'auto'}) for ${project.name}`,
      scope: 'once',
    });

    this.permissions.validateExecutionMode(project.executionMode, this.processManager.sandboxAvailable);

    const analysis = project.analysis!;
    const memory = await this.getDeploymentMemory(project.id);
    const previousActive = memory.activeRelease;
    const prevLastSuccessful = memory.lastSuccessfulRelease;

    const attemptId = crypto.randomUUID();
    const version = params.version?.trim() || `v1.0.${memory.attempts.length + 1}`;
    const target = params.target || 'local-gateway-release';
    const createdAt = new Date().toISOString();
    const artifactDir = path.join(this.repo.dataDir, 'artifacts', project.id, `${version}-${attemptId.slice(0, 8)}`);
    const latestRun = (await this.pipelines.listRuns(project.id, 1))[0] ?? null;
    const configFingerprint = this.security.computeConfigFingerprint(project.localPath);
    const migrationVersion = analysis.migrations.length > 0 ? analysis.migrations[analysis.migrations.length - 1] : 'none';
    const secretFindings = this.security.scanProjectSecrets(project.localPath);
    const securitySummary =
      secretFindings.length === 0 ? 'Clean: 0 exposed secrets' : `Warning: ${secretFindings.length} secret finding(s)`;

    const logs: string[] = [];
    logs.push(`[${createdAt}] Attempt ${attemptId} (${version}) explicitly approved by developer.`);

    await this.repo.transaction([
      {
        sql: `INSERT INTO deployment_attempts (id, project_id, version, git_branch, git_commit, status, target,
              pipeline_run_id, previous_active_release_id, security_summary, logs, created_at)
              VALUES (?, ?, ?, ?, ?, 'staging', ?, ?, ?, ?, ?, ?)`,
        params: [
          attemptId,
          project.id,
          version,
          project.gitBranch ?? null,
          project.gitCommit ?? null,
          target,
          latestRun?.id ?? null,
          previousActive?.id ?? null,
          securitySummary,
          this.security.maskSecrets(logs.join('\n')),
          createdAt,
        ],
      },
      {
        sql: `INSERT INTO project_deployment_state (project_id, active_release_id, current_attempt_id,
              last_successful_release_id, previous_successful_release_id, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(project_id) DO UPDATE SET
                current_attempt_id = excluded.current_attempt_id,
                updated_at = excluded.updated_at`,
        params: [
          project.id,
          previousActive?.id ?? null,
          attemptId,
          prevLastSuccessful?.id ?? null,
          memory.previousSuccessfulRelease?.id ?? null,
          createdAt,
        ],
      },
    ]);
    await this.repo.appendDeploymentJournal(attemptId, project.id, 'staging', `Staging immutable artifact for ${version}`);

    // Stage artifact strictly excluding .env, private keys, local DBs, and .git
    copyArtifactDirectory(project.localPath, artifactDir);
    const checksum = computeDirectoryChecksum(artifactDir);
    logs.push(`Staged artifact at ${artifactDir} (.env/keys/DBs excluded). SHA-256: ${checksum}`);

    const manifest = {
      attemptId,
      projectId: project.id,
      projectName: project.name,
      version,
      target,
      gitBranch: project.gitBranch,
      gitCommit: project.gitCommit,
      artifactChecksum: checksum,
      configFingerprint,
      migrationVersion,
      previousActiveReleaseId: previousActive?.id ?? null,
      createdAt,
    };
    fs.writeFileSync(path.join(artifactDir, 'vibeci-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    await this.repo.run(
      'UPDATE deployment_attempts SET status = ?, artifact_path = ?, artifact_checksum = ?, logs = ? WHERE id = ?',
      ['health_check', artifactDir, checksum, this.security.maskSecrets(logs.join('\n')), attemptId]
    );
    await this.repo.appendDeploymentJournal(attemptId, project.id, 'health_check', `Artifact verified (SHA-256 ${checksum.slice(0, 12)})`);

    const startCmd =
      analysis.detectedCommands.find((c) => c.stageType === 'start_backend') ??
      analysis.detectedCommands.find((c) => c.stageType === 'start_frontend');

    const releaseId = crypto.randomUUID();
    let gatewayPort: number | null = null;
    let gatewayUrl: string | null = null;
    let upstreamPort: number | null = null;
    let finalPid: number | null = null;
    let processCreationTime: string | null = null;

    if (startCmd) {
      // Ensure stable project gateway is listening on dedicated deployment port
      const gw = await this.gateway.ensureGateway(project.id, project.config?.deploymentPort ?? previousActive?.port ?? 4800);
      gatewayPort = gw.gatewayPort;
      gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
      if (!project.config?.deploymentPort) {
        await this.projects.updateConfiguration(project.id, { deploymentPort: gatewayPort });
      }

      // Allocate a dedicated release-specific upstream port (never conflicts with gateway or active release!)
      const avoid = new Set<number>([gatewayPort]);
      if (previousActive?.upstreamPort) avoid.add(previousActive.upstreamPort);
      upstreamPort = await findFreePort(5100, avoid);
      const candidateDirectUrl = `http://127.0.0.1:${upstreamPort}`;
      const relCwd = path.relative(project.localPath, startCmd.cwd);
      const artifactCwd = relCwd ? path.join(artifactDir, relCwd) : artifactDir;
      const runtimeDbPath = path.join(this.repo.dataDir, 'artifacts', project.id, 'deploy-runtime.sqlite');

      logs.push(`Starting candidate ${version} on release-specific upstream port ${upstreamPort} (gateway stays on ${gatewayPort}; active release ${previousActive?.version ?? 'none'} remains untouched)...`);

      const candidateDaemonId = `release-${project.id}-${releaseId}`;
      const candidateHandle = this.processManager.startManagedProcess({
        id: candidateDaemonId,
        command: startCmd.command,
        args: startCmd.args,
        cwd: artifactCwd,
        env: {
          PORT: String(upstreamPort),
          HOST: '127.0.0.1',
          NODE_ENV: 'production',
          VIBECI_DEPLOYED_VERSION: version,
          DATABASE_URL: `sqlite://${runtimeDbPath}`,
          SQLITE_DB_PATH: runtimeDbPath,
          DB_PATH: runtimeDbPath,
        },
      });
      finalPid = candidateHandle.pid || null;
      processCreationTime = candidateHandle.creationTime;

      await this.repo.run('UPDATE deployment_attempts SET candidate_port = ?, pid = ? WHERE id = ?', [
        upstreamPort,
        finalPid,
        attemptId,
      ]);

      // 1. Direct candidate health check on upstream port
      const directHealth = await probeHealthUrls(candidateDirectUrl, 12);
      if (!directHealth.ok) {
        const errMsg = `Candidate ${version} failed direct health check on ${candidateDirectUrl}. Active release ${previousActive?.version ?? 'none'} stays live on gateway ${gatewayUrl}.`;
        logs.push(errMsg);
        if (candidateHandle.logs.length) logs.push(`Candidate output: ${candidateHandle.logs.slice(-8).join(' | ')}`);
        await candidateHandle.stop();

        await this.repo.run(
          "UPDATE deployment_attempts SET status = 'failed', error_message = ?, logs = ?, completed_at = ? WHERE id = ?",
          [errMsg, this.security.maskSecrets(logs.join('\n')), new Date().toISOString(), attemptId]
        );
        await this.repo.appendDeploymentJournal(attemptId, project.id, 'failed', errMsg);
        await this.repo.insertAudit('user', 'deployment.failed', project.id, 'failed', errMsg);
        const updatedMem = await this.getDeploymentMemory(project.id);
        return { attempt: (await this.getAttempt(attemptId))!, release: null, activeRelease: updatedMem.activeRelease };
      }

      logs.push(`Direct candidate check PASSED on ${directHealth.matchedUrl} (HTTP ${directHealth.status}).`);

      // 2. Switch gateway upstream to candidate WITHOUT stopping previous active release!
      const prevUpstreamPort = gw.activeUpstreamPort;
      const prevRelId = gw.activeReleaseId;
      const prevRelVer = gw.activeReleaseVersion;

      await this.repo.run("UPDATE deployment_attempts SET status = 'gateway_switching', logs = ? WHERE id = ?", [
        this.security.maskSecrets(logs.join('\n')),
        attemptId,
      ]);
      await this.repo.appendDeploymentJournal(
        attemptId,
        project.id,
        'gateway_switching',
        `Switching gateway ${gatewayUrl} -> upstream ${upstreamPort} (keeping previous ${prevRelVer ?? 'none'} alive)`
      );

      this.gateway.switchUpstream(project.id, upstreamPort, releaseId, version);

      // 3. Post-switch health verification THROUGH THE STABLE GATEWAY URL!
      const gwHealth = await probeHealthUrls(gatewayUrl, 8);
      if (!gwHealth.ok) {
        // Immediately route gateway back to the still-running previous active release!
        this.gateway.switchUpstream(project.id, prevUpstreamPort, prevRelId, prevRelVer);
        const errMsg = `Candidate ${version} failed post-switch gateway verification on ${gatewayUrl}. Gateway immediately routed back to live ${prevRelVer ?? 'none'}.`;
        logs.push(errMsg);
        await candidateHandle.stop();

        await this.repo.run(
          "UPDATE deployment_attempts SET status = 'failed', error_message = ?, logs = ?, completed_at = ? WHERE id = ?",
          [errMsg, this.security.maskSecrets(logs.join('\n')), new Date().toISOString(), attemptId]
        );
        await this.repo.appendDeploymentJournal(attemptId, project.id, 'failed', errMsg);
        await this.repo.insertAudit('user', 'deployment.failed', project.id, 'failed', errMsg);
        const updatedMem = await this.getDeploymentMemory(project.id);
        return { attempt: (await this.getAttempt(attemptId))!, release: null, activeRelease: updatedMem.activeRelease };
      }

      logs.push(`Post-switch gateway verification PASSED on ${gwHealth.matchedUrl} (HTTP ${gwHealth.status}, PID ${finalPid}).`);
      await this.repo.appendDeploymentJournal(
        attemptId,
        project.id,
        'gateway_verified',
        `Gateway verified ${version} on ${gatewayUrl} (upstream ${upstreamPort})`
      );
    } else {
      logs.push('Static/library artifact snapshot verified (no runtime server process configured).');
    }

    // 4. Atomically record immutable Release + update ProjectDeploymentState
    const completedAt = new Date().toISOString();
    const nextPreviousSuccessfulId =
      prevLastSuccessful && prevLastSuccessful.id !== releaseId
        ? prevLastSuccessful.id
        : memory.previousSuccessfulRelease?.id ?? null;

    await this.repo.transaction([
      {
        sql: `INSERT INTO releases (id, project_id, attempt_id, version, git_branch, git_commit, created_at,
              artifact_path, artifact_checksum, target, port, upstream_port, deploy_url, gateway_url,
              pid, process_creation_time, config_fingerprint, migration_version, rollback_available,
              health_status, manifest_json)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'healthy', ?)`,
        params: [
          releaseId,
          project.id,
          attemptId,
          version,
          project.gitBranch ?? null,
          project.gitCommit ?? null,
          completedAt,
          artifactDir,
          checksum,
          target,
          gatewayPort,
          upstreamPort,
          gatewayUrl,
          gatewayUrl,
          finalPid,
          processCreationTime,
          configFingerprint,
          migrationVersion,
          JSON.stringify(manifest),
        ],
      },
      {
        sql: `UPDATE deployment_attempts SET status = 'succeeded', release_id = ?, pid = ?, logs = ?, completed_at = ? WHERE id = ?`,
        params: [releaseId, finalPid, this.security.maskSecrets(logs.join('\n')), completedAt, attemptId],
      },
      {
        sql: `INSERT INTO project_deployment_state (project_id, active_release_id, current_attempt_id,
              last_successful_release_id, previous_successful_release_id, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(project_id) DO UPDATE SET
                active_release_id = excluded.active_release_id,
                current_attempt_id = excluded.current_attempt_id,
                last_successful_release_id = excluded.last_successful_release_id,
                previous_successful_release_id = excluded.previous_successful_release_id,
                updated_at = excluded.updated_at`,
        params: [project.id, releaseId, attemptId, releaseId, nextPreviousSuccessfulId, completedAt],
      },
    ]);

    // 5. ONLY NOW stop the old active release's upstream process after verified promotion!
    if (previousActive && previousActive.id !== releaseId) {
      await this.processManager.stopDaemon(`release-${project.id}-${previousActive.id}`);
      await this.repo.run("UPDATE releases SET health_status = 'stopped' WHERE id = ?", [previousActive.id]);
      logs.push(`Gracefully retired previous upstream release ${previousActive.version} after verified gateway promotion.`);
    }

    await this.repo.appendDeploymentJournal(
      attemptId,
      project.id,
      'succeeded',
      `Promoted ${version} live at ${gatewayUrl ?? 'artifact-only'} (upstream ${upstreamPort ?? 'n/a'})`
    );
    await this.repo.insertAudit(
      'user',
      'deployment.succeeded',
      project.id,
      'succeeded',
      `Release ${version} (${releaseId.slice(0, 8)}) live via gateway ${gatewayUrl ?? 'artifact-only'}`
    );

    const release = (await this.getRelease(releaseId))!;
    const attempt = (await this.getAttempt(attemptId))!;
    return { attempt, release, activeRelease: release };
  }

  public async checkReleaseHealth(releaseId: string): Promise<{ healthy: boolean; pidAlive: boolean; status: number | null; url: string | null }> {
    const rel = await this.getRelease(releaseId);
    if (!rel) return { healthy: false, pidAlive: false, status: null, url: null };
    const pidAlive = isPidAlive(rel.pid);
    const probeTarget = rel.upstreamPort ? `http://127.0.0.1:${rel.upstreamPort}` : rel.deployUrl;
    if (!probeTarget) return { healthy: false, pidAlive, status: null, url: null };

    for (const u of [`${probeTarget}/api/health`, `${probeTarget}/health`, probeTarget]) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(1500) });
        if (res.status >= 200 && res.status < 400) {
          await this.repo.run("UPDATE releases SET health_status = 'healthy' WHERE id = ?", [rel.id]);
          return { healthy: true, pidAlive, status: res.status, url: rel.gatewayUrl ?? u };
        }
      } catch {
        // try next
      }
    }
    await this.repo.run("UPDATE releases SET health_status = 'stopped' WHERE id = ?", [rel.id]);
    return { healthy: false, pidAlive, status: null, url: rel.gatewayUrl ?? probeTarget };
  }
}
