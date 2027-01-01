import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DeploymentChangeSummary,
  DeploymentRecord,
  DeploymentReview,
  DeploymentStatus,
} from '../types.js';
import type { VibeDatabase } from '../db/database.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';
import { findFreePort } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import type { PipelineEngine } from './pipelineEngine.js';
import type { PreviewEngine } from './previewEngine.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';

const COPY_SKIP = new Set(['.git', '.vibeci', 'coverage', '.cache']);

function copyDirectoryRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (COPY_SKIP.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    const stat = fs.lstatSync(s);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      copyDirectoryRecursive(s, d);
    } else if (stat.isFile()) {
      fs.copyFileSync(s, d);
    }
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
      ) continue;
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

export class DeploymentEngine {
  constructor(
    private readonly db: VibeDatabase,
    private readonly security: SecurityEngine,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly pipelines: PipelineEngine,
    private readonly previews: PreviewEngine,
    private readonly diagnostics: DiagnosticEngine
  ) {}

  public mapRow(r: Record<string, unknown>): DeploymentRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      version: String(r.version),
      gitBranch: r.git_branch ? String(r.git_branch) : null,
      gitCommit: r.git_commit ? String(r.git_commit) : null,
      deployedAt: String(r.deployed_at),
      artifactPath: String(r.artifact_path),
      artifactChecksum: String(r.artifact_checksum),
      target: String(r.target),
      port: r.port != null ? Number(r.port) : null,
      deployUrl: r.deploy_url ? String(r.deploy_url) : null,
      status: r.status as DeploymentStatus,
      previousSuccessfulDeploymentId: r.previous_successful_deployment_id
        ? String(r.previous_successful_deployment_id)
        : null,
      pipelineRunId: r.pipeline_run_id ? String(r.pipeline_run_id) : null,
      securitySummary: String(r.security_summary ?? ''),
      logs: String(r.logs ?? ''),
      configFingerprint: String(r.config_fingerprint ?? ''),
      migrationVersion: String(r.migration_version ?? 'none'),
      rollbackAvailable: Boolean(r.rollback_available),
      isCurrent: Boolean(r.is_current),
      healthStatus: (r.health_status as DeploymentRecord['healthStatus']) ?? 'unknown',
      manifestJson: String(r.manifest_json ?? '{}'),
    };
  }

  public listDeployments(projectId?: string): DeploymentRecord[] {
    const rows = projectId
      ? (this.db.db
          .prepare('SELECT * FROM deployments WHERE project_id = ? ORDER BY deployed_at DESC')
          .all(projectId) as Array<Record<string, unknown>>)
      : (this.db.db
          .prepare('SELECT * FROM deployments ORDER BY deployed_at DESC LIMIT 50')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapRow(r));
  }

  public getDeployment(id: string): DeploymentRecord | null {
    const row = this.db.db
      .prepare('SELECT * FROM deployments WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  public getDeploymentMemory(projectId: string): {
    currentDeployment: DeploymentRecord | null;
    lastSuccessfulDeployment: DeploymentRecord | null;
    history: DeploymentRecord[];
  } {
    const history = this.listDeployments(projectId);
    const currentDeployment = history.find((d) => d.isCurrent) ?? history[0] ?? null;
    const lastSuccessfulDeployment =
      history.find((d) => d.status === 'succeeded' && d.id !== currentDeployment?.id) ??
      history.find((d) => d.status === 'succeeded') ??
      null;
    return { currentDeployment, lastSuccessfulDeployment, history };
  }

  public async computeChanges(projectId: string, baseDeploymentId?: string | null): Promise<DeploymentChangeSummary> {
    const project = this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);

    const memory = this.getDeploymentMemory(projectId);
    const baseDep = baseDeploymentId
      ? this.getDeployment(baseDeploymentId)
      : memory.lastSuccessfulDeployment ?? memory.currentDeployment;

    const addedFiles: string[] = [];
    const modifiedFiles: string[] = [];
    const deletedFiles: string[] = [];
    const commitLog: string[] = [];

    if (project.isGitRepo) {
      // Working tree status
      const stRes = await this.processManager.runCommand({
        taskId: `git-status-${crypto.randomUUID()}`,
        command: 'git',
        args: ['status', '--porcelain'],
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

      // Compare against last deployed commit if different
      if (baseDep?.gitCommit && project.gitCommit && baseDep.gitCommit !== project.gitCommit) {
        const diffRes = await this.processManager.runCommand({
          taskId: `git-diff-names-${crypto.randomUUID()}`,
          command: 'git',
          args: ['diff', '--name-status', `${baseDep.gitCommit}..HEAD`],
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
        args: ['log', '-n', '8', '--oneline'],
        cwd: project.localPath,
        timeoutMs: 10_000,
      });
      for (const l of logRes.stdout.split(/\r?\n/)) {
        if (l.trim()) commitLog.push(l.trim());
      }
    } else if (baseDep && fs.existsSync(baseDep.artifactPath)) {
      // Compare filesystem snapshot against last deployment artifact when not a Git repo
      const snapFiles = new Map<string, string>();
      const curFiles = new Map<string, string>();
      const hashFiles = (root: string, targetMap: Map<string, string>) => {
        const walk = (dir: string) => {
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (COPY_SKIP.has(e.name) || e.name === 'node_modules') continue;
            const full = path.join(dir, e.name);
            const s = fs.lstatSync(full);
            if (s.isSymbolicLink()) continue;
            if (s.isDirectory()) walk(full);
            else if (s.isFile()) {
              const rel = path.relative(root, full).replace(/\\/g, '/');
              const h = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex');
              targetMap.set(rel, h);
            }
          }
        };
        walk(root);
      };
      hashFiles(baseDep.artifactPath, snapFiles);
      hashFiles(project.localPath, curFiles);

      for (const [f, h] of curFiles) {
        if (!snapFiles.has(f)) addedFiles.push(f);
        else if (snapFiles.get(f) !== h) modifiedFiles.push(f);
      }
      for (const f of snapFiles.keys()) {
        if (!curFiles.has(f)) deletedFiles.push(f);
      }
    }

    const allChanged = [...addedFiles, ...modifiedFiles, ...deletedFiles];
    const configChanges = allChanged.filter((f) => /(package\.json|\.env|tsconfig|vite\.config|docker|config)/i.test(f));
    const apiChanges = allChanged.filter((f) => /(route|api|controller|server|endpoint)/i.test(f));
    const migrationChanges = allChanged.filter((f) => /migration|schema\.sql/i.test(f));

    // Dependency diff when package.json changed vs base snapshot
    const depChanges = { added: [] as string[], removed: [] as string[], updated: [] as string[] };
    const curPkgPath = path.join(project.localPath, 'package.json');
    const basePkgPath = baseDep ? path.join(baseDep.artifactPath, 'package.json') : null;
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
      baseDeploymentId: baseDep?.id ?? null,
      baseCommit: baseDep?.gitCommit ?? null,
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

  /**
   * Explicit-request-only code diff (never dumped automatically into dashboard or reports).
   */
  public async getExplicitGitDiff(projectId: string, filePath?: string): Promise<string> {
    const project = this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    if (!project.isGitRepo) return 'Git diff is unavailable because this folder is not a Git repository.';
    const args = ['diff', '--unified=3'];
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

  public async compareDeployments(fromId: string, toId: string): Promise<{
    from: DeploymentRecord;
    to: DeploymentRecord;
    addedFiles: string[];
    modifiedFiles: string[];
    deletedFiles: string[];
    configChanged: boolean;
    migrationChanged: boolean;
  }> {
    const from = this.getDeployment(fromId);
    const to = this.getDeployment(toId);
    if (!from || !to) throw new Error('Both deployment IDs must exist to compare.');

    const addedFiles: string[] = [];
    const modifiedFiles: string[] = [];
    const deletedFiles: string[] = [];

    if (fs.existsSync(from.artifactPath) && fs.existsSync(to.artifactPath)) {
      const scan = (root: string) => {
        const map = new Map<string, string>();
        const walk = (dir: string) => {
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.name === 'node_modules' || e.name === '.git' || e.name === 'deploy-runtime.sqlite') continue;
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
    const latestRun = this.pipelines.listRuns(projectId, 1)[0] ?? null;
    const openIssues = this.diagnostics.listIssues(projectId, true);
    const memory = this.getDeploymentMemory(projectId);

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
    if (!previewHealth.running) warnings.push('Live preview is currently stopped; start preview to inspect runtime health.');
    if (changes.migrationChanges.length > 0) {
      remainingRisks.push(`Database migrations changed (${changes.migrationChanges.join(', ')}). Rollback of DB schema requires separate manual approval.`);
    }
    if (criticalIssues > 0) {
      remainingRisks.push(`${criticalIssues} critical open issue(s) remain unresolved.`);
    }

    const productionReadiness: 'ready' | 'warning' | 'blocked' =
      criticalIssues > 0 || !securityPassed
        ? 'blocked'
        : !latestRun || !buildPassed || !testsPassed || highIssues > 0
        ? 'warning'
        : 'ready';

    const nextSeq = memory.history.length + 1;
    const resolvedVersion = version?.trim() || `v1.0.${nextSeq}`;

    return {
      projectId,
      version: resolvedVersion,
      target: 'local-managed-process',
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
        deploymentTarget: 'Local Managed Deployment (127.0.0.1)',
        version: resolvedVersion,
        commitHash: project.gitCommit ?? 'unversioned-local',
        artifactPathPreview: path.join(this.db.dataDir, 'artifacts', projectId, resolvedVersion),
        envStatus: `${project.analysis?.envReferences.length ?? 0} referenced env var(s); config fingerprint ${this.security.computeConfigFingerprint(project.localPath)}`,
        migrationPlan:
          changes.migrationChanges.length > 0
            ? `Apply detected migration changes: ${changes.migrationChanges.join(', ')}`
            : 'No new database migrations detected',
        backupInfo: memory.lastSuccessfulDeployment
          ? `Previous working snapshot preserved: ${memory.lastSuccessfulDeployment.version} (${memory.lastSuccessfulDeployment.id.slice(0, 8)})`
          : 'Initial deployment — snapshot will be archived for future rollback',
        rollbackPlan: memory.lastSuccessfulDeployment
          ? `Instant artifact rollback available to ${memory.lastSuccessfulDeployment.version} (checksum ${memory.lastSuccessfulDeployment.artifactChecksum.slice(0, 12)}). DB rollback handled separately.`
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
   * Executes a real local deployment ONLY when explicitly approved by the developer.
   * Snapshots artifact, computes SHA-256 checksum, writes manifest, starts deployed app, verifies health,
   * and persists both current and previous successful deployment memory in SQLite.
   */
  public async executeLocalDeployment(params: {
    projectId: string;
    approvedByUser: boolean;
    version?: string;
    target?: string;
  }): Promise<DeploymentRecord> {
    this.permissions.requireExplicitApproval({
      action: 'deploy_local',
      actor: 'user',
      projectId: params.projectId,
      approvedByUser: params.approvedByUser,
      details: `Local deployment for project ${params.projectId}`,
    });

    const project = await this.projects.reanalyseProject(params.projectId);
    const analysis = project.analysis!;
    const memory = this.getDeploymentMemory(project.id);
    const previousSuccessful =
      memory.history.find((d) => d.status === 'succeeded') ?? null;

    const deploymentId = crypto.randomUUID();
    const version = params.version?.trim() || `v1.0.${memory.history.length + 1}`;
    const target = params.target || 'local-managed-process';
    const deployedAt = new Date().toISOString();
    const artifactDir = path.join(this.db.dataDir, 'artifacts', project.id, `${version}-${deploymentId.slice(0, 8)}`);
    const latestRun = this.pipelines.listRuns(project.id, 1)[0] ?? null;
    const configFingerprint = this.security.computeConfigFingerprint(project.localPath);
    const migrationVersion = analysis.migrations.length > 0 ? analysis.migrations[analysis.migrations.length - 1] : 'none';
    const secretFindings = this.security.scanProjectSecrets(project.localPath);
    const securitySummary =
      secretFindings.length === 0
        ? 'Clean: 0 exposed secrets'
        : `Warning: ${secretFindings.length} secret finding(s)`;

    const logs: string[] = [];
    logs.push(`[${deployedAt}] Deployment ${deploymentId} (${version}) approved by developer.`);
    logs.push(`Creating immutable deployment snapshot at ${artifactDir}...`);

    // 1. Snapshot verified project into artifacts directory
    copyDirectoryRecursive(project.localPath, artifactDir);
    const checksum = computeDirectoryChecksum(artifactDir);
    logs.push(`Artifact snapshot created. SHA-256: ${checksum}`);

    const manifest = {
      deploymentId,
      projectId: project.id,
      projectName: project.name,
      version,
      target,
      gitBranch: project.gitBranch,
      gitCommit: project.gitCommit,
      artifactChecksum: checksum,
      configFingerprint,
      migrationVersion,
      previousSuccessfulDeploymentId: previousSuccessful?.id ?? null,
      deployedAt,
    };
    fs.writeFileSync(path.join(artifactDir, 'vibeci-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    // Insert deploying record first for crash-recovery durability
    this.db.db
      .prepare(
        `INSERT INTO deployments (id, project_id, version, git_branch, git_commit, deployed_at,
          artifact_path, artifact_checksum, target, status, previous_successful_deployment_id,
          pipeline_run_id, security_summary, logs, config_fingerprint, migration_version,
          rollback_available, is_current, health_status, manifest_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'deploying', ?, ?, ?, ?, ?, ?, 0, 0, 'unknown', ?)`
      )
      .run(
        deploymentId,
        project.id,
        version,
        project.gitBranch ?? null,
        project.gitCommit ?? null,
        deployedAt,
        artifactDir,
        checksum,
        target,
        previousSuccessful?.id ?? null,
        latestRun?.id ?? null,
        securitySummary,
        this.security.maskSecrets(logs.join('\n')),
        configFingerprint,
        migrationVersion,
        JSON.stringify(manifest)
      );

    // 2. Start deployed artifact locally if runnable and verify post-deployment health
    const startCmd =
      analysis.detectedCommands.find((c) => c.stageType === 'start_backend') ??
      analysis.detectedCommands.find((c) => c.stageType === 'start_frontend');

    let deployPort: number | null = null;
    let deployUrl: string | null = null;
    let healthy = true;

    if (startCmd) {
      await this.processManager.stopDaemon(`deploy-${project.id}`);
      deployPort = await findFreePort(4800);
      deployUrl = `http://127.0.0.1:${deployPort}`;
      const relCwd = path.relative(project.localPath, startCmd.cwd);
      const artifactCwd = relCwd ? path.join(artifactDir, relCwd) : artifactDir;
      const runtimeDbPath = path.join(this.db.dataDir, 'artifacts', project.id, 'deploy-runtime.sqlite');

      logs.push(`Starting deployed artifact on ${deployUrl}...`);
      const handle = this.processManager.startManagedProcess({
        id: `deploy-${project.id}`,
        command: startCmd.command,
        args: startCmd.args,
        cwd: artifactCwd,
        env: {
          PORT: String(deployPort),
          HOST: '127.0.0.1',
          NODE_ENV: 'production',
          VIBECI_DEPLOYED_VERSION: version,
          DATABASE_URL: `sqlite://${runtimeDbPath}`,
          SQLITE_DB_PATH: runtimeDbPath,
          DB_PATH: runtimeDbPath,
        },
      });

      // Post-deployment health probe (up to 8s)
      healthy = false;
      const healthUrls = [`${deployUrl}/api/health`, `${deployUrl}/health`, deployUrl];
      for (let attempt = 0; attempt < 16 && !healthy; attempt++) {
        for (const u of healthUrls) {
          try {
            const r = await fetch(u, { signal: AbortSignal.timeout(700) });
            if (r.status >= 200 && r.status < 400) {
              healthy = true;
              logs.push(`Post-deployment health check PASSED on ${u} (HTTP ${r.status}).`);
              break;
            }
          } catch {
            // retry
          }
        }
        if (!healthy) await new Promise((r) => setTimeout(r, 500));
      }

      if (!healthy) {
        logs.push(`Post-deployment health check FAILED. Process output: ${handle.logs.slice(-10).join(' | ')}`);
        await handle.stop();
      }
    } else {
      logs.push('Artifact snapshot verified (static/library project without runtime server process).');
    }

    const finalStatus: DeploymentStatus = healthy ? 'succeeded' : 'failed';
    const healthStatus = healthy ? 'healthy' : 'unhealthy';

    if (healthy) {
      this.db.db.prepare('UPDATE deployments SET is_current = 0 WHERE project_id = ?').run(project.id);
    }

    this.db.db
      .prepare(
        `UPDATE deployments SET port = ?, deploy_url = ?, status = ?, logs = ?,
         rollback_available = ?, is_current = ?, health_status = ? WHERE id = ?`
      )
      .run(
        deployPort,
        deployUrl,
        finalStatus,
        this.security.maskSecrets(logs.join('\n')),
        healthy ? 1 : 0,
        healthy ? 1 : 0,
        healthStatus,
        deploymentId
      );

    this.db.insertAudit(
      'user',
      'deployment.execute',
      project.id,
      healthy ? 'succeeded' : 'failed',
      `Deployment ${version} (${deploymentId.slice(0, 8)}) ${finalStatus} on ${deployUrl ?? 'artifact-only'}`
    );

    return this.getDeployment(deploymentId)!;
  }

  public async checkDeploymentHealth(deploymentId: string): Promise<{ healthy: boolean; status: number | null; url: string | null }> {
    const dep = this.getDeployment(deploymentId);
    if (!dep || !dep.deployUrl) return { healthy: false, status: null, url: null };
    for (const u of [`${dep.deployUrl}/api/health`, dep.deployUrl]) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(2000) });
        if (res.status >= 200 && res.status < 400) {
          this.db.db.prepare("UPDATE deployments SET health_status = 'healthy' WHERE id = ?").run(dep.id);
          return { healthy: true, status: res.status, url: u };
        }
      } catch {
        // try next
      }
    }
    this.db.db.prepare("UPDATE deployments SET health_status = 'stopped' WHERE id = ?").run(dep.id);
    return { healthy: false, status: null, url: dep.deployUrl };
  }
}
