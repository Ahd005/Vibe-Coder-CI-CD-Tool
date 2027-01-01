import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ReleaseRecord } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';
import { findFreePort } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import { DeploymentEngine, computeDirectoryChecksum } from './deploymentEngine.js';

export class RollbackManager {
  constructor(
    private readonly repo: VibeRepository,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly deployments: DeploymentEngine
  ) {}

  /**
   * Safely rolls back the active release to a checksum-verified previous release snapshot.
   * Preserves all attempt & release history and strictly separates database migration rollback.
   */
  public async rollbackToRelease(params: {
    projectId: string;
    targetReleaseId?: string;
    approvedByUser: boolean;
    acknowledgeDatabaseNotRolledBack: boolean;
  }): Promise<{
    restoredRelease: ReleaseRecord;
    databaseNotice: string;
    healthVerified: boolean;
  }> {
    const project = await this.projects.getProject(params.projectId);
    if (!project) throw new Error(`Project not found: ${params.projectId}`);

    const memory = await this.deployments.getDeploymentMemory(project.id);
    const target = params.targetReleaseId
      ? await this.deployments.getRelease(params.targetReleaseId)
      : memory.previousSuccessfulRelease && memory.previousSuccessfulRelease.id !== memory.activeRelease?.id
      ? memory.previousSuccessfulRelease
      : memory.releases.find((r) => r.id !== memory.activeRelease?.id && r.rollbackAvailable) ?? null;

    if (!target || target.projectId !== project.id) {
      throw new Error('No previous known-good release found to roll back to.');
    }
    if (!target.rollbackAvailable || !fs.existsSync(target.artifactPath)) {
      throw new Error(`Artifact snapshot for release ${target.version} is missing or unavailable.`);
    }

    await this.permissions.requireExplicitApproval({
      action: 'rollback_artifact',
      actor: 'user',
      projectId: project.id,
      approvedByUser: params.approvedByUser,
      details: `Roll back ${project.name} to verified release ${target.version} (${target.id.slice(0, 8)})`,
    });

    if (!params.acknowledgeDatabaseNotRolledBack) {
      throw new Error(
        'Rollback safety gate: Acknowledge that artifact rollback does NOT automatically revert database migrations (DB rollback requires separate backup & explicit approval).'
      );
    }

    // 1. Verify immutable SHA-256 artifact checksum before restoring
    const actualChecksum = computeDirectoryChecksum(target.artifactPath);
    if (actualChecksum !== target.artifactChecksum) {
      await this.repo.insertAudit(
        'user',
        'rollback.integrity_check',
        project.id,
        'failed',
        `Checksum mismatch for ${target.id}: expected ${target.artifactChecksum}, got ${actualChecksum}`
      );
      throw new Error('Rollback aborted: artifact SHA-256 integrity verification failed.');
    }

    const rollbackAttemptId = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.repo.run(
      `INSERT INTO deployment_attempts (id, project_id, release_id, version, git_branch, git_commit, status, target,
        previous_active_release_id, artifact_path, artifact_checksum, security_summary, logs, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'rolling_back', ?, ?, ?, ?, 'Checksum verified', ?, ?)`,
      [
        rollbackAttemptId,
        project.id,
        target.id,
        `${target.version} (rollback)`,
        target.gitBranch ?? null,
        target.gitCommit ?? null,
        target.target,
        memory.activeRelease?.id ?? null,
        target.artifactPath,
        target.artifactChecksum,
        `[${now}] Rollback initiated to ${target.version} (SHA-256 verified).`,
        now,
      ]
    );

    // 2. Start verified previous artifact and confirm health BEFORE mutating active_release_id
    const analysis = project.analysis ?? (await this.projects.reanalyseProject(project.id)).analysis!;
    const startCmd =
      analysis.detectedCommands.find((c) => c.stageType === 'start_backend') ??
      analysis.detectedCommands.find((c) => c.stageType === 'start_frontend');

    let deployPort = target.port ?? (await findFreePort(4800));
    let deployUrl = `http://127.0.0.1:${deployPort}`;
    let pid: number | null = null;
    let healthy = true;

    if (startCmd) {
      await this.processManager.stopDaemon(`deploy-${project.id}`);
      deployPort = await findFreePort(project.config?.deploymentPort ?? target.port ?? 4800);
      deployUrl = `http://127.0.0.1:${deployPort}`;
      const relCwd = path.relative(project.localPath, startCmd.cwd);
      const artifactCwd = relCwd ? path.join(target.artifactPath, relCwd) : target.artifactPath;
      const runtimeDbPath = path.join(this.repo.dataDir, 'artifacts', project.id, 'deploy-runtime.sqlite');

      const handle = this.processManager.startManagedProcess({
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
      pid = handle.pid || null;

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
        if (!healthy) await new Promise((r) => setTimeout(r, 450));
      }
    }

    const doneAt = new Date().toISOString();
    if (!healthy) {
      await this.repo.run(
        "UPDATE deployment_attempts SET status = 'failed', error_message = 'Rollback target failed health check', completed_at = ? WHERE id = ?",
        [doneAt, rollbackAttemptId]
      );
      throw new Error(`Rollback target ${target.version} started but failed post-rollback health verification.`);
    }

    // 3. Atomically update active_release_id & preserve complete history
    const txOps: Array<{ sql: string; params?: unknown[] }> = [
      {
        sql: "UPDATE releases SET port = ?, deploy_url = ?, pid = ?, health_status = 'healthy' WHERE id = ?",
        params: [deployPort, deployUrl, pid, target.id],
      },
      {
        sql: "UPDATE deployment_attempts SET status = 'rolled_back', pid = ?, completed_at = ? WHERE id = ?",
        params: [pid, doneAt, rollbackAttemptId],
      },
      {
        sql: `INSERT INTO project_deployment_state (project_id, active_release_id, current_attempt_id,
              last_successful_release_id, previous_successful_release_id, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(project_id) DO UPDATE SET
                active_release_id = excluded.active_release_id,
                current_attempt_id = excluded.current_attempt_id,
                updated_at = excluded.updated_at`,
        params: [
          project.id,
          target.id,
          rollbackAttemptId,
          memory.lastSuccessfulRelease?.id ?? target.id,
          memory.previousSuccessfulRelease?.id ?? null,
          doneAt,
        ],
      },
    ];
    if (memory.activeRelease && memory.activeRelease.id !== target.id) {
      txOps.push({
        sql: "UPDATE releases SET health_status = 'stopped' WHERE id = ?",
        params: [memory.activeRelease.id],
      });
    }
    await this.repo.transaction(txOps);

    await this.repo.insertAudit(
      'user',
      'rollback.execute',
      project.id,
      'succeeded',
      `Rolled back ${project.name} from ${memory.activeRelease?.version ?? 'none'} to ${target.version} on ${deployUrl} (PID ${pid})`
    );

    return {
      restoredRelease: (await this.deployments.getRelease(target.id))!,
      databaseNotice:
        'Application artifact rolled back safely with verified SHA-256 integrity. Database schema/data was NOT modified automatically; create a backup before running any down-migration.',
      healthVerified: healthy,
    };
  }
}
