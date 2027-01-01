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
  | 'share_context_cloud_ai';

/**
 * Deny-by-default permission gate backed by persistent `permission_records` and `audit_logs`.
 * Also enforces honest execution mode reporting (never claims Windows child processes are sandboxed).
 */
export class PermissionManager {
  constructor(private readonly repo: VibeRepository) {}

  public async requireExplicitApproval(params: {
    action: SensitiveAction;
    actor: 'user' | 'system' | 'mcp' | 'ai';
    projectId: string | null;
    approvedByUser: boolean;
    details: string;
  }): Promise<void> {
    await this.repo.recordPermission({
      projectId: params.projectId,
      action: params.action,
      actor: params.actor,
      approved: params.approvedByUser,
      details: params.details,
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
      `Explicitly approved: ${params.details}`
    );
  }

  public validateExecutionMode(mode: ExecutionMode, sandboxAvailable: boolean): void {
    if (mode === 'isolated_sandbox' && !sandboxAvailable) {
      throw new Error(
        'Execution blocked: Isolated sandbox mode was requested, but no verified container/VM runtime (e.g. Docker) is available on this host. Switch to Trusted Project Mode explicitly if you trust this repository.'
      );
    }
  }
}
