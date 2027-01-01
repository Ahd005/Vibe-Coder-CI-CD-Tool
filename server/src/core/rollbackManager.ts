import fs from 'node:fs';
import path from 'node:path';
import type { DeploymentRecord } from '../types.js';
import type { VibeDatabase } from '../db/database.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';
import { findFreePort } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import { DeploymentEngine, computeDirectoryChecksum } from './deploymentEngine.js';

export class RollbackManager {
  constructor(
    private readonly db: VibeDatabase,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly deployments: DeploymentEngine
  ) {}

  /**
   * Safely rolls back the running deployment to a verified previous artifact snapshot.
   * Database rollback is strictly separated and NEVER performed implicitly.
   */
  public async rollbackToDeployment(params: {
    projectId: string;
    targetDeploymentId?: string;
    approvedByUser: boolean;
    acknowledgeDatabaseNotRolledBack: boolean;
  }): Promise<{
    restoredDeployment: DeploymentRecord;
    databaseNotice: string;
    healthVerified: boolean;
  }> {
    const project = this.projects.getProject(params.projectId);
    if (!project) throw new Error(`Project not found: ${params.projectId}`);

    const memory = this.deployments.getDeploymentMemory(project.id);
    const target = params.targetDeploymentId
      ? this.deployments.getDeployment(params.targetDeploymentId)
      : memory.lastSuccessfulDeployment;

    if (!target || target.projectId !== project.id) {
      throw new Error('No previous known-good deployment found to roll back to.');
    }
    if (!target.rollbackAvailable || !fs.existsSync(target.artifactPath)) {
      throw new Error(`Artifact snapshot for deployment ${target.version} is missing or unavailable.`);
    }

    this.permissions.requireExplicitApproval({
      action: 'rollback_artifact',
      actor: 'user',
      projectId: project.id,
      approvedByUser: params.approvedByUser,
      details: `Roll back ${project.name} to verified artifact ${target.version} (${target.id.slice(0, 8)})`,
    });

    if (!params.acknowledgeDatabaseNotRolledBack) {
      throw new Error(
        'Rollback safety gate: Please acknowledge that artifact rollback does NOT automatically reverse database migrations (DB rollback requires separate backup & explicit approval).'
      );
    }

    // 1. Verify immutable artifact checksum before restoring
    const actualChecksum = computeDirectoryChecksum(target.artifactPath);
    if (actualChecksum !== target.artifactChecksum) {
      this.db.insertAudit(
        'user',
        'rollback.integrity_check',
        project.id,
        'failed',
        `Checksum mismatch for ${target.id}: expected ${target.artifactChecksum}, got ${actualChecksum}`
      );
      throw new Error('Rollback aborted: artifact checksum integrity verification failed.');
    }

    // 2. Restart deployed local process from the verified artifact snapshot
    const analysis = project.analysis ?? (await this.projects.reanalyseProject(project.id)).analysis!;
    const startCmd =
      analysis.detectedCommands.find((c) => c.stageType === 'start_backend') ??
      analysis.detectedCommands.find((c) => c.stageType === 'start_frontend');

    let deployPort = target.port ?? (await findFreePort(4800));
    let deployUrl = `http://127.0.0.1:${deployPort}`;
    let healthy = true;

    if (startCmd) {
      await this.processManager.stopDaemon(`deploy-${project.id}`);
      deployPort = await findFreePort(4800);
      deployUrl = `http://127.0.0.1:${deployPort}`;
      const relCwd = path.relative(project.localPath, startCmd.cwd);
      const artifactCwd = relCwd ? path.join(target.artifactPath, relCwd) : target.artifactPath;
      const runtimeDbPath = path.join(this.db.dataDir, 'artifacts', project.id, 'deploy-runtime.sqlite');

      this.processManager.startManagedProcess({
        id: `deploy-${project.id}`,
        command: startCmd.command,
        args: startCmd.args,
        cwd: artifactCwd,
        env: {
          PORT: String(deployPort),
          HOST: '127.0.0.1',
          NODE_ENV: 'production',
          VIBECI_DEPLOYED_VERSION: target.version,
          VIBECI_ROLLED_BACK: '1',
          DATABASE_URL: `sqlite://${runtimeDbPath}`,
          SQLITE_DB_PATH: runtimeDbPath,
          DB_PATH: runtimeDbPath,
        },
      });

      healthy = false;
      for (let i = 0; i < 16 && !healthy; i++) {
        for (const u of [`${deployUrl}/api/health`, `${deployUrl}/health`, deployUrl]) {
          try {
            const res = await fetch(u, { signal: AbortSignal.timeout(700) });
            if (res.status >= 200 && res.status < 400) {
              healthy = true;
              break;
            }
          } catch {
            // retry
          }
        }
        if (!healthy) await new Promise((r) => setTimeout(r, 500));
      }
    }

    // 3. Preserve full deployment history (never delete!), mark previous current as rolled_back, restore target as current
    const prevCurrent = memory.currentDeployment;
    this.db.db.prepare('UPDATE deployments SET is_current = 0 WHERE project_id = ?').run(project.id);
    if (prevCurrent && prevCurrent.id !== target.id) {
      this.db.db
        .prepare("UPDATE deployments SET status = 'rolled_back', health_status = 'stopped' WHERE id = ?")
        .run(prevCurrent.id);
    }

    const note = `\n[${new Date().toISOString()}] Rolled back to verified artifact ${target.version} (checksum verified). Health: ${healthy ? 'healthy' : 'unhealthy'}.`;
    this.db.db
      .prepare(
        `UPDATE deployments SET is_current = 1, port = ?, deploy_url = ?, health_status = ?, logs = logs || ? WHERE id = ?`
      )
      .run(deployPort, deployUrl, healthy ? 'healthy' : 'unhealthy', note, target.id);

    this.db.insertAudit(
      'user',
      'rollback.execute',
      project.id,
      healthy ? 'succeeded' : 'failed',
      `Rolled back ${project.name} from ${prevCurrent?.version ?? 'none'} to ${target.version} on ${deployUrl}`
    );

    return {
      restoredDeployment: this.deployments.getDeployment(target.id)!,
      databaseNotice:
        'Application artifact rolled back safely with verified SHA-256 integrity. Database schema/data was NOT modified automatically; create a backup before running any down-migration.',
      healthVerified: healthy,
    };
  }
}
