import fs from 'node:fs';
import { VibeRepository } from '../db/repository.js';
import { CredentialStore } from '../security/credentialStore.js';
import { SecurityEngine } from '../security/securityEngine.js';
import { LocalSecurityScanner } from '../security/localSecurityScanner.js';
import { PermissionManager } from '../security/permissionManager.js';
import { ConcurrencyController } from './concurrency.js';
import { ProcessManager, verifyProcessIdentity, killProcessTree } from './processManager.js';
import { AdapterRegistry } from './adapterRegistry.js';
import { ProjectAnalyser } from './projectAnalyser.js';
import { ProjectManager } from './projectManager.js';
import { DiagnosticEngine } from './diagnosticEngine.js';
import { PipelineEngine } from './pipelineEngine.js';
import { PreviewEngine } from './previewEngine.js';
import { AiIntegrationManager } from './aiProvider.js';
import { DeploymentGateway } from './deploymentGateway.js';
import { DeploymentEngine, computeDirectoryChecksum } from './deploymentEngine.js';
import { RollbackManager } from './rollbackManager.js';
import { ReportGenerator } from './reportGenerator.js';
import { BrowserTestingAgent } from './browserTestingAgent.js';
import { DockerSandboxAdapter } from './dockerSandboxAdapter.js';
import { ApplicationTestingEngine } from './applicationTestingEngine.js';
import { WorkflowTestingEngine } from './workflowTestingEngine.js';
import { QualityAgent } from './qualityAgent.js';
import { VersionManager } from './versionManager.js';
import type { AuditLogEntry } from '../types.js';

/**
 * Shared Application Service Layer for VibeCI.
 * Both the Authenticated Local HTTP API and the MCP Stdio Server invoke ONLY this shared service layer.
 */
export class VibeCiEngine {
  public readonly repo: VibeRepository;
  public readonly credentials: CredentialStore;
  public readonly security: SecurityEngine;
  public readonly securityScanner: LocalSecurityScanner;
  public readonly permissions: PermissionManager;
  public readonly concurrency: ConcurrencyController;
  public readonly processManager: ProcessManager;
  public readonly adapters: AdapterRegistry;
  public readonly analyser: ProjectAnalyser;
  public readonly projects: ProjectManager;
  public readonly diagnostics: DiagnosticEngine;
  public readonly pipelines: PipelineEngine;
  public readonly previews: PreviewEngine;
  public readonly ai: AiIntegrationManager;
  public readonly gateway: DeploymentGateway;
  public readonly deployments: DeploymentEngine;
  public readonly rollbacks: RollbackManager;
  public readonly reports: ReportGenerator;
  public readonly browserAgent: BrowserTestingAgent;
  public readonly dockerSandbox: DockerSandboxAdapter;
  public readonly appTester: ApplicationTestingEngine;
  public readonly workflows: WorkflowTestingEngine;
  public readonly qualityAgent: QualityAgent;
  public readonly versions: VersionManager;

  public startupRecoverySummary: string[] = [];
  public dbIntegrity = 'unknown';

  private constructor(dataDir?: string) {
    this.repo = new VibeRepository(dataDir);
    this.credentials = new CredentialStore(this.repo.dataDir);
    this.security = new SecurityEngine(this.credentials);
    this.permissions = new PermissionManager(this.repo);
    this.concurrency = new ConcurrencyController();
    this.dockerSandbox = new DockerSandboxAdapter();
    this.processManager = new ProcessManager(this.security, this.dockerSandbox);
    this.securityScanner = new LocalSecurityScanner(this.repo, this.security, this.processManager);
    this.adapters = new AdapterRegistry();
    this.analyser = new ProjectAnalyser(this.security, this.adapters);
    this.projects = new ProjectManager(this.repo, this.security, this.permissions, this.processManager, this.analyser);
    this.diagnostics = new DiagnosticEngine(this.repo, this.security);
    this.pipelines = new PipelineEngine(
      this.repo,
      this.security,
      this.securityScanner,
      this.permissions,
      this.processManager,
      this.projects,
      this.diagnostics
    );
    this.previews = new PreviewEngine(
      this.repo,
      this.security,
      this.permissions,
      this.processManager,
      this.projects,
      this.diagnostics,
      this.credentials,
      this.dockerSandbox
    );
    this.ai = new AiIntegrationManager(
      this.repo,
      this.credentials,
      this.security,
      this.permissions,
      this.projects,
      this.pipelines
    );
    this.gateway = new DeploymentGateway();
    this.deployments = new DeploymentEngine(
      this.repo,
      this.security,
      this.permissions,
      this.processManager,
      this.projects,
      this.pipelines,
      this.previews,
      this.diagnostics,
      this.gateway
    );
    this.rollbacks = new RollbackManager(
      this.repo,
      this.permissions,
      this.processManager,
      this.projects,
      this.deployments
    );
    this.reports = new ReportGenerator(this.security);
    this.browserAgent = new BrowserTestingAgent(this.repo, this.security, this.diagnostics);
    this.appTester = new ApplicationTestingEngine(this.processManager);
    this.workflows = new WorkflowTestingEngine(this.repo, this.browserAgent);
    this.versions = new VersionManager(this.repo, this.security, this.permissions, this.processManager);
    this.qualityAgent = new QualityAgent(
      this.repo,
      this.projects,
      this.pipelines,
      this.previews,
      this.diagnostics,
      this.browserAgent,
      this.dockerSandbox,
      this.appTester,
      this.workflows
    );
  }

  public static async create(dataDir?: string): Promise<VibeCiEngine> {
    const engine = new VibeCiEngine(dataDir);
    const { integrity } = await engine.repo.init();
    engine.dbIntegrity = integrity;
    // Safely migrate any legacy V1 encrypted credentials in SQLite into the OS vault
    await engine.credentials.migrateLegacySqliteCredentials(engine.repo);
    await engine.reconcileOnStartup();
    return engine;
  }

  /**
   * Automatic crash recovery on startup:
   * - Verifies PID identity & process creation time before touching any OS process (never kills unrelated PIDs!).
   * - Reconciles pipelines, orphaned preview sessions, incomplete deployment attempts, and active releases.
   * - If an active release is STILL alive and healthy on its upstream port across a VibeCI restart,
   *   automatically restores local gateway routing to it without restarting the user's application!
   * - Never blindly retries an interrupted deployment.
   */
  private async reconcileOnStartup(): Promise<void> {
    const now = new Date().toISOString();

    // 1. Recover interrupted pipeline runs
    const staleRuns = await this.repo.all("SELECT id, project_id FROM pipeline_runs WHERE status IN ('running', 'queued')");
    for (const r of staleRuns) {
      const id = String(r.id);
      const pid = String(r.project_id);
      await this.repo.transaction([
        {
          sql: "UPDATE pipeline_runs SET status = 'interrupted', ended_at = ?, summary = 'Interrupted by unexpected shutdown; reconciled on restart.' WHERE id = ?",
          params: [now, id],
        },
        {
          sql: "UPDATE pipeline_stages SET status = 'cancelled', ended_at = ? WHERE run_id = ? AND status IN ('running', 'pending')",
          params: [now, id],
        },
      ]);
      const msg = `Recovered interrupted pipeline run ${id.slice(0, 8)}.`;
      this.startupRecoverySummary.push(msg);
      await this.repo.insertAudit('system', 'crash_recovery.pipeline', pid, 'succeeded', msg);
    }

    // 2. Reconcile preview sessions (resumes verified live Safe Preview sessions OR safely cleans abandoned ones!)
    const previewNotices = await this.previews.recoverSessionsOnStartup();
    this.startupRecoverySummary.push(...previewNotices);

    // 3. Reconcile incomplete deployment attempts (NEVER auto-retry!)
    const staleAttempts = await this.repo.all(
      "SELECT * FROM deployment_attempts WHERE status IN ('queued', 'running', 'staging', 'health_check', 'gateway_switching', 'activating', 'rolling_back')"
    );
    for (const att of staleAttempts) {
      const id = String(att.id);
      const projId = String(att.project_id);
      const pidCheck = verifyProcessIdentity(att.pid ? Number(att.pid) : null);
      const note = `Interrupted on shutdown (PID ${att.pid ?? 'none'} alive=${pidCheck.identity.alive}). Marked interrupted; previous active release preserved. Never auto-redeployed.`;
      await this.repo.run(
        "UPDATE deployment_attempts SET status = 'interrupted', error_message = ?, completed_at = ? WHERE id = ?",
        [note, now, id]
      );
      await this.repo.appendDeploymentJournal(id, projId, 'interrupted', note);
      this.deployments.addRecoveryNotice(projId, `Deployment attempt ${att.version} was interrupted and reconciled safely.`);
      this.startupRecoverySummary.push(note);
      await this.repo.insertAudit('system', 'crash_recovery.deployment', projId, 'succeeded', note);
    }

    // 4. Verify active releases (checksum + PID identity + health); restore gateway routing if still live!
    const states = await this.repo.all('SELECT * FROM project_deployment_state WHERE active_release_id IS NOT NULL');
    for (const st of states) {
      const relId = String(st.active_release_id);
      const projId = String(st.project_id);
      const rel = await this.deployments.getRelease(relId);
      if (!rel) continue;

      const artifactExists = fs.existsSync(rel.artifactPath);
      const checksumOk = artifactExists && computeDirectoryChecksum(rel.artifactPath) === rel.artifactChecksum;
      const pidCheck = verifyProcessIdentity(rel.pid, rel.processCreationTime);
      const health = await this.deployments.checkReleaseHealth(rel.id);

      if (!checksumOk) {
        const msg = `Active release ${rel.version} artifact integrity warning (missing or modified on disk).`;
        this.deployments.addRecoveryNotice(projId, msg);
        this.startupRecoverySummary.push(msg);
      } else if (health.healthy && rel.upstreamPort && rel.port) {
        // Restore stable gateway routing automatically to the already-healthy upstream release!
        try {
          await this.gateway.ensureGateway(projId, rel.port);
          this.gateway.switchUpstream(projId, rel.upstreamPort, rel.id, rel.version);
          const msg = `Restored gateway http://127.0.0.1:${rel.port} -> live upstream ${rel.upstreamPort} (${rel.version}, PID verified=${pidCheck.matches}).`;
          this.deployments.addRecoveryNotice(projId, msg);
          this.startupRecoverySummary.push(msg);
        } catch {
          // ignore if port busy
        }
      } else if (!health.healthy && rel.deployUrl) {
        const msg = `Active release ${rel.version} is stopped after restart (SHA-256 verified). Re-deploy or Rollback to restart.`;
        this.deployments.addRecoveryNotice(projId, msg);
      }
    }
  }

  public async getAuditLogs(limit = 100): Promise<AuditLogEntry[]> {
    const rows = await this.repo.all('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT ?', [limit]);
    return rows.map((r) => ({
      id: String(r.id),
      timestamp: String(r.timestamp),
      actor: r.actor as AuditLogEntry['actor'],
      action: String(r.action),
      projectId: r.project_id ? String(r.project_id) : null,
      outcome: r.outcome as AuditLogEntry['outcome'],
      details: this.security.maskSecrets(String(r.details)),
    }));
  }

  public async getDashboardSummary() {
    const [projects, runs, attempts, releases, openIssues] = await Promise.all([
      this.projects.listProjects(),
      this.pipelines.listRuns(undefined, 30),
      this.deployments.listAllAttempts(30),
      this.deployments.listAllReleases(30),
      this.diagnostics.listAllOpenIssues(),
    ]);

    const finishedRuns = runs.filter((r) => r.status === 'passed' || r.status === 'failed');
    const passedRuns = finishedRuns.filter((r) => r.status === 'passed');
    const buildSuccessRate =
      finishedRuns.length > 0 ? Math.round((passedRuns.length / finishedRuns.length) * 100) : null;

    const criticalIssues = openIssues.filter((i) => i.severity === 'Critical' || i.severity === 'High');
    const securityAlerts = openIssues.filter((i) => /secret|vulnerab|security/i.test(i.category));

    const firstProjectMem = projects[0] ? await this.deployments.getDeploymentMemory(projects[0].id) : null;

    return {
      projectCount: projects.length,
      latestRun: runs[0] ?? null,
      buildSuccessRate,
      totalRuns: runs.length,
      activeRelease: firstProjectMem?.activeRelease ?? releases[0] ?? null,
      currentAttempt: firstProjectMem?.currentAttempt ?? attempts[0] ?? null,
      lastSuccessfulRelease: firstProjectMem?.lastSuccessfulRelease ?? releases[0] ?? null,
      previousSuccessfulRelease: firstProjectMem?.previousSuccessfulRelease ?? null,
      activeDiffersFromLastSuccessful: firstProjectMem?.activeDiffersFromLastSuccessful ?? false,
      gateway: firstProjectMem?.gateway ?? null,
      recentAttempts: attempts.slice(0, 8),
      openIssueCount: openIssues.length,
      criticalIssueCount: criticalIssues.length,
      securityAlertCount: securityAlerts.length,
      recentIssues: openIssues.slice(0, 8),
      runtimeInfo: {
        nodeVersion: process.version,
        sandboxAvailable: this.processManager.sandboxAvailable,
        dockerCapabilities: this.dockerSandbox.probeCapabilities(),
        browserTestingAvailable: this.browserAgent.isAvailable(),
        browserEngineName: this.browserAgent.detectedBrowser.name,
        credentialBackend: this.credentials.backendType,
        credentialSecurityNote: this.credentials.securityNote,
        dbIntegrity: this.dbIntegrity,
        migrationBackupPath: this.repo.migrationBackupPath,
        startupRecoverySummary: this.startupRecoverySummary,
      },
    };
  }

  public async shutdown(): Promise<void> {
    await this.gateway.stopAll();
    await this.previews.stopAll();
    await this.processManager.stopAll();
    await this.repo.close();
  }
}
