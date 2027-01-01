import type { VibeDatabase } from '../db/database.js';

export type SensitiveAction =
  | 'install_dependencies'
  | 'apply_code_fix'
  | 'deploy_local'
  | 'rollback_artifact'
  | 'rollback_database'
  | 'remote_deploy'
  | 'share_context_cloud_ai';

/**
 * Deny-by-default permission gate for high-risk actions.
 */
export class PermissionManager {
  constructor(private readonly db: VibeDatabase) {}

  public requireExplicitApproval(params: {
    action: SensitiveAction;
    actor: 'user' | 'system' | 'mcp' | 'ai';
    projectId: string | null;
    approvedByUser: boolean;
    details: string;
  }): void {
    if (!params.approvedByUser) {
      this.db.insertAudit(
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

    this.db.insertAudit(
      params.actor,
      `permission.${params.action}`,
      params.projectId,
      'allowed',
      `Explicitly approved: ${params.details}`
    );
  }
}
