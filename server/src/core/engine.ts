import { VibeDatabase } from '../db/database.js';
import { CredentialStore } from '../security/credentialStore.js';
import { SecurityEngine } from '../security/securityEngine.js';
import { PermissionManager } from '../security/permissionManager.js';
import { ProcessManager } from './processManager.js';
import { ProjectAnalyser } from './projectAnalyser.js';
import { ProjectManager } from './projectManager.js';
import { DiagnosticEngine } from './diagnosticEngine.js';
import { PipelineEngine } from './pipelineEngine.js';
import { PreviewEngine } from './previewEngine.js';
import { AiIntegrationManager } from './aiProvider.js';
import { DeploymentEngine } from './deploymentEngine.js';
import { RollbackManager } from './rollbackManager.js';
import { ReportGenerator } from './reportGenerator.js';
import type { AuditLogEntry } from '../types.js';

export class VibeCiEngine {
  public readonly db: VibeDatabase;
  public readonly credentials: CredentialStore;
  public readonly security: SecurityEngine;
  public readonly permissions: PermissionManager;
  public readonly processManager: ProcessManager;
  public readonly analyser: ProjectAnalyser;
  public readonly projects: ProjectManager;
  public readonly diagnostics: DiagnosticEngine;
  public readonly pipelines: PipelineEngine;
  public readonly previews: PreviewEngine;
  public readonly ai: AiIntegrationManager;
  public readonly deployments: DeploymentEngine;
  public readonly rollbacks: RollbackManager;
  public readonly reports: ReportGenerator;

  constructor(dataDir?: string) {
    this.db = new VibeDatabase(dataDir);
    this.credentials = new CredentialStore(this.db.dataDir);
    this.security = new SecurityEngine(this.credentials);
    this.permissions = new PermissionManager(this.db);
    this.processManager = new ProcessManager(this.security);
    this.analyser = new ProjectAnalyser(this.security);
    this.projects = new ProjectManager(this.db, this.security, this.processManager, this.analyser);
    this.diagnostics = new DiagnosticEngine(this.db, this.security);
    this.pipelines = new PipelineEngine(
      this.db,
      this.security,
      this.permissions,
      this.processManager,
      this.projects,
      this.diagnostics
    );
    this.previews = new PreviewEngine(this.db, this.processManager, this.projects, this.diagnostics);
    this.ai = new AiIntegrationManager(
      this.db,
      this.credentials,
      this.security,
      this.permissions,
      this.projects,
      this.pipelines
    );
    this.deployments = new DeploymentEngine(
      this.db,
      this.security,
      this.permissions,
      this.processManager,
      this.projects,
      this.pipelines,
      this.previews,
      this.diagnostics
    );
    this.rollbacks = new RollbackManager(
      this.db,
      this.permissions,
      this.processManager,
      this.projects,
      this.deployments
    );
    this.reports = new ReportGenerator(this.security);
  }

  public getAuditLogs(limit = 100): AuditLogEntry[] {
    const rows = this.db.db
      .prepare('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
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

  public getDashboardSummary() {
    const projects = this.projects.listProjects();
    const runs = this.pipelines.listRuns(undefined, 30);
    const deployments = this.deployments.listDeployments();
    const openIssues = this.diagnostics.listAllOpenIssues();

    const finishedRuns = runs.filter((r) => r.status === 'passed' || r.status === 'failed');
    const passedRuns = finishedRuns.filter((r) => r.status === 'passed');
    const buildSuccessRate =
      finishedRuns.length > 0 ? Math.round((passedRuns.length / finishedRuns.length) * 100) : null;

    const criticalIssues = openIssues.filter((i) => i.severity === 'Critical' || i.severity === 'High');
    const securityAlerts = openIssues.filter((i) => /secret|vulnerab|security/i.test(i.category));

    const currentDeployment = deployments.find((d) => d.isCurrent) ?? deployments[0] ?? null;
    const lastSuccessfulDeployment =
      deployments.find((d) => d.status === 'succeeded' && d.id !== currentDeployment?.id) ??
      deployments.find((d) => d.status === 'succeeded') ??
      null;

    return {
      projectCount: projects.length,
      latestRun: runs[0] ?? null,
      buildSuccessRate,
      totalRuns: runs.length,
      currentDeployment,
      lastSuccessfulDeployment,
      recentDeployments: deployments.slice(0, 8),
      openIssueCount: openIssues.length,
      criticalIssueCount: criticalIssues.length,
      securityAlertCount: securityAlerts.length,
      recentIssues: openIssues.slice(0, 8),
    };
  }

  public async shutdown(): Promise<void> {
    await this.previews.stopAll();
    await this.processManager.stopAll();
    this.db.close();
  }
}
