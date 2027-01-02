import type { ExecutionMode } from '../types.js';
import type { VibeRepository } from '../db/repository.js';

export type SensitiveAction =
  | 'install_dependencies'
  | 'execute_untrusted_script'
  | 'apply_code_fix'
  | 'revert_code_fix'
  | 'deploy_local'
  | 'rollback_artifact'
  | 'rollback_database'
  | 'remote_deploy'
  | 'share_context_cloud_ai'
  | 'version_switch'
  | 'version_promote_stable'
  | 'version_local_verification'
  | 'version_emergency_recovery';

/**
 * Deny-by-default scoped permission gate.
 * Persists exact action scope (project, executionMode, executable, arguments, workingDir, expiration)
 * in `permission_records` and never converts a single approval into unrestricted script permission.
 */
export class PermissionManager {
  constructor(private readonly repo: VibeRepository) {}

  public async requireExplicitApproval(params: {
    action: SensitiveAction;
    actor: 'user' | 'system' | 'mcp' | 'ai';
    projectId: string | null;
    approvedByUser: boolean;
    details: string;
    executionMode?: ExecutionMode;
    executable?: string | null;
    arguments?: string | null;
    workingDir?: string | null;
    scope?: 'once' | 'session';
    ttlSeconds?: number;
  }): Promise<string> {
    const expiresAt = params.approvedByUser
      ? new Date(Date.now() + (params.ttlSeconds ?? 300) * 1000).toISOString()
      : null;

    const permId = await this.repo.recordPermission({
      projectId: params.projectId,
      action: params.action,
      actor: params.actor,
      approved: params.approvedByUser,
      details: params.details,
      executionMode: params.executionMode ?? 'trusted_local',
      executable: params.executable ?? null,
      arguments: params.arguments ?? null,
      workingDir: params.workingDir ?? null,
      scope: params.scope ?? 'once',
      expiresAt,
    });

    if (!params.approvedByUser) {
      await this.repo.insertAudit(
        params.actor,
        `permission.${params.action}`,
        params.projectId,
        'denied',
        `Blocked without explicit developer approval: ${params.details}`
      );
      throw new Error(
        `Permission denied: '${params.action}' requires explicit developer approval. (${params.details})`
      );
    }

    await this.repo.insertAudit(
      params.actor,
      `permission.${params.action}`,
      params.projectId,
      'allowed',
      `Scoped approval (${params.scope ?? 'once'}, id=${permId.slice(0, 8)}): ${params.details}`
    );
    return permId;
  }

  public validateExecutionMode(mode: ExecutionMode, sandboxAvailable: boolean): void {
    if (mode === 'isolated_sandbox' && !sandboxAvailable) {
      throw new Error(
        'Execution blocked: Isolated sandbox mode was requested, but no verified container/VM runtime (e.g. Docker) is available on this host. Switch explicitly to Trusted Local Mode if you trust this repository.'
      );
    }
  }
}
