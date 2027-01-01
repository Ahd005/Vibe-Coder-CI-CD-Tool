import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ReleaseRecord } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';
import { findFreePort } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import { DeploymentEngine, computeDirectoryChecksum, probeHealthUrls } from './deploymentEngine.js';

export class RollbackManager {
  constructor(
    private readonly repo: VibeRepository,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly deployments: DeploymentEngine
  ) {}

  /**
   * Gateway-backed safe artifact rollback:
   * 1. Verifies target release's immutable SHA-256 artifact checksum.
   * 2. Starts target release on its own upstream port while current active release remains running.
   * 3. Verifies target directly, switches gateway to target, verifies THROUGH THE GATEWAY URL.
   * 4. Updates ONLY `active_release_id` & `current_attempt_id` — NEVER deletes or rewrites historical
   *    `last_successful_release_id` / `previous_successful_release_id` or past release records!
   * 5. Stops old active upstream process only after target is verified live through the gateway.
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
      executionMode: project.executionMode,
      workingDir: project.localPath,
      details: `Roll back ${project.name} to verified release ${target.version} (${target.id.slice(0, 8)})`,
      scope: 'once',
    });

    if (!params.acknowledgeDatabaseNotRolledBack) {
      throw new Error(
        'Rollback safety gate: Acknowledge that artifact rollback does NOT automatically revert database migrations (DB rollback requires separate backup & explicit approval).'
      );
    }

    // 1. Verify immutable SHA-256 artifact integrity before restoring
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
       VALUES (?, ?, ?, ?, ?, ?, 'rolling_back', ?, ?, ?, ?, 'SHA-256 verified', ?, ?)`,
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
    await this.repo.appendDeploymentJournal(
      rollbackAttemptId,
      project.id,
      'rolling_back',
      `Verified SHA-256 for ${target.version}; starting rollback upstream`
    );

    const analysis = project.analysis ?? (await this.projects.reanalyseProject(project.id)).analysis!;
    const startCmd =
      analysis.detectedCommands.find((c) => c.stageType === 'start_backend') ??
      analysis.detectedCommands.find((c) => c.stageType === 'start_frontend');

    let gatewayPort = project.config?.deploymentPort ?? target.port ?? 4800;
    let gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
    let upstreamPort: number | null = target.upstreamPort ?? null;
    let pid: number | null = null;
    let creationTime: string | null = null;
    let healthy = true;

    if (startCmd) {
      const gw = await this.deployments.gateway.ensureGateway(project.id, gatewayPort);
      gatewayPort = gw.gatewayPort;
      gatewayUrl = `http://127.0.0.1:${gatewayPort}`;

      const avoid = new Set<number>([gatewayPort]);
      if (memory.activeRelease?.upstreamPort) avoid.add(memory.activeRelease.upstreamPort);
      upstreamPort = await findFreePort(5100, avoid);
      const directUrl = `http://127.0.0.1:${upstreamPort}`;

      const relCwd = path.relative(project.localPath, startCmd.cwd);
      const artifactCwd = relCwd ? path.join(target.artifactPath, relCwd) : target.artifactPath;
      const runtimeDbPath = path.join(this.repo.dataDir, 'artifacts', project.id, 'deploy-runtime.sqlite');

      const handle = this.processManager.startManagedProcess({
        id: `release-${project.id}-${target.id}`,
        command: startCmd.command,
        args: startCmd.args,
        cwd: artifactCwd,
        env: {
          PORT: String(upstreamPort),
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
      creationTime = handle.creationTime;

      const directHealth = await probeHealthUrls(directUrl, 12);
      if (!directHealth.ok) {
        await handle.stop();
        await this.repo.run(
          "UPDATE deployment_attempts SET status = 'failed', error_message = 'Rollback target failed direct health check', completed_at = ? WHERE id = ?",
          [new Date().toISOString(), rollbackAttemptId]
        );
        throw new Error(`Rollback aborted: ${target.version} failed direct health check. Previous active release remains live.`);
      }

      const prevUpstream = gw.activeUpstreamPort;
      const prevRelId = gw.activeReleaseId;
      const prevRelVer = gw.activeReleaseVersion;

      this.deployments.gateway.switchUpstream(project.id, upstreamPort, target.id, target.version);
      const gwHealth = await probeHealthUrls(gatewayUrl, 8);
      healthy = gwHealth.ok;

      if (!healthy) {
        this.deployments.gateway.switchUpstream(project.id, prevUpstream, prevRelId, prevRelVer);
        await handle.stop();
        await this.repo.run(
          "UPDATE deployment_attempts SET status = 'failed', error_message = 'Rollback target failed gateway verification', completed_at = ? WHERE id = ?",
          [new Date().toISOString(), rollbackAttemptId]
        );
        throw new Error(`Rollback target ${target.version} failed gateway verification; routed back to ${prevRelVer ?? 'previous'}.`);
      }
    }

    const doneAt = new Date().toISOString();
    const txOps: Array<{ sql: string; params?: unknown[] }> = [
      {
        sql: `UPDATE releases SET port = ?, upstream_port = ?, deploy_url = ?, gateway_url = ?,
              pid = ?, process_creation_time = ?, health_status = 'healthy' WHERE id = ?`,
        params: [gatewayPort, upstreamPort, gatewayUrl, gatewayUrl, pid, creationTime, target.id],
      },
      {
        sql: "UPDATE deployment_attempts SET status = 'rolled_back', candidate_port = ?, pid = ?, completed_at = ? WHERE id = ?",
        params: [upstreamPort, pid, doneAt, rollbackAttemptId],
      },
      // Preserve last_successful_release_id & previous_successful_release_id intact; change ONLY active_release_id & current_attempt_id!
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

    if (memory.activeRelease && memory.activeRelease.id !== target.id) {
      await this.processManager.stopDaemon(`release-${project.id}-${memory.activeRelease.id}`);
    }

    await this.repo.appendDeploymentJournal(
      rollbackAttemptId,
      project.id,
      'rolled_back',
      `Gateway switched to verified ${target.version} at ${gatewayUrl} (upstream ${upstreamPort ?? 'n/a'})`
    );
    await this.repo.insertAudit(
      'user',
      'rollback.execute',
      project.id,
      'succeeded',
      `Rolled back ${project.name} from ${memory.activeRelease?.version ?? 'none'} to ${target.version} via gateway ${gatewayUrl}`
    );

    return {
      restoredRelease: (await this.deployments.getRelease(target.id))!,
      databaseNotice:
        'Application artifact rolled back safely with verified SHA-256 integrity. Historical release records were preserved intact; Active Release now differs from Last Successful Release. Database schema/data was NOT modified automatically.',
      healthVerified: healthy,
    };
  }
}
