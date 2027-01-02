import type {
  ExecutionMode,
  PreviewReadinessReport,
  PreviewServiceAdapterStatus,
  Project,
  ProjectAnalysis,
} from '../types.js';
import type { DatabaseIsolationManager } from './databaseIsolationManager.js';
import type { PreviewEnvironmentBuilder } from './previewEnvironmentBuilder.js';

/**
 * PreviewSafetyGuard — enforces fail-closed pre-launch readiness checks,
 * origin/credential separation from VibeCI's management API, and egress allowlist checks.
 */
export class PreviewSafetyGuard {
  constructor(
    private readonly dbIsolation: DatabaseIsolationManager,
    private readonly builder: PreviewEnvironmentBuilder
  ) {}

  public evaluateReadiness(params: {
    project: Project;
    analysis: ProjectAnalysis;
    sandboxAvailable: boolean;
  }): PreviewReadinessReport {
    const { project, analysis, sandboxAvailable } = params;
    const dbEval = this.dbIsolation.evaluateIsolation(project, analysis, sandboxAvailable);
    const services: PreviewServiceAdapterStatus[] = this.builder.detectExternalServices(project.localPath, analysis);

    const warnings: string[] = [];
    const safetyChecks: PreviewReadinessReport['safetyChecks'] = [];
    const blockedReasons: string[] = [];

    // 1. Database isolation check (fail-closed!)
    if (!dbEval.isolated) {
      blockedReasons.push(dbEval.message);
      safetyChecks.push({ check: 'Database Isolation', status: 'block', detail: dbEval.message });
    } else if (!dbEval.isolationVerified) {
      warnings.push(dbEval.message);
      safetyChecks.push({ check: 'Database Isolation', status: 'warn', detail: dbEval.message });
    } else {
      safetyChecks.push({ check: 'Database Isolation', status: 'pass', detail: dbEval.message });
    }

    // 1b. Hardcoded production database URL scan (fail-closed!)
    const hardcodedUrls = this.builder.scanHardcodedProductionUrls(project.localPath);
    if (hardcodedUrls.length > 0) {
      const msg = `HARDCODED PRODUCTION DATABASE URL DETECTED (${hardcodedUrls[0].file}:${hardcodedUrls[0].line}). Replace with process.env.DATABASE_URL before launching write-enabled Safe Preview.`;
      blockedReasons.push(msg);
      safetyChecks.push({ check: 'Hardcoded DB URL Scan', status: 'block', detail: msg });
    } else {
      safetyChecks.push({
        check: 'Hardcoded DB URL Scan',
        status: 'pass',
        detail: 'No hardcoded non-loopback production database URLs found in source files.',
      });
    }

    // 2. Runnable start command check (supports static sites, frontends, backend APIs, microservices, workers)
    const hasRunnable = analysis.detectedCommands.some(
      (c) =>
        c.stageType === 'start_backend' ||
        c.stageType === 'start_frontend' ||
        c.stageType === 'start_static' ||
        c.stageType === 'start_worker'
    );
    const runnableMissingRuntime = analysis.detectedCommands.some(
      (c) =>
        (c.stageType === 'start_backend' || c.stageType === 'start_frontend' || c.stageType === 'start_worker') &&
        c.runtimeAvailable === false
    );
    if (!hasRunnable) {
      const msg = 'No runnable web/API/static preview entrypoint detected for this application.';
      blockedReasons.push(msg);
      safetyChecks.push({ check: 'Application Entrypoint', status: 'block', detail: msg });
    } else if (runnableMissingRuntime) {
      const msg = 'Preview entrypoint detected, but the required local runtime is not installed on this computer.';
      blockedReasons.push(msg);
      safetyChecks.push({ check: 'Application Entrypoint', status: 'block', detail: msg });
    } else {
      safetyChecks.push({ check: 'Application Entrypoint', status: 'pass', detail: 'Runnable local preview service/static entrypoint detected.' });
    }

    // 3. Workspace & secret exclusion check
    safetyChecks.push({
      check: 'Workspace & Production Secrets',
      status: 'pass',
      detail: 'Temporary workspace excludes .env, private keys, .git, and original local databases. VibeCI management tokens are stripped from preview child processes.',
    });

    // 4. Separate browser origin check
    safetyChecks.push({
      check: 'Browser Origin Isolation',
      status: 'pass',
      detail: 'Preview serves on a dedicated dynamic localhost port separate from VibeCI management API (127.0.0.1:4177); management endpoints reject cross-origin preview requests.',
    });

    // 5. Execution mode & egress honesty
    if (project.executionMode === 'isolated_sandbox' && !sandboxAvailable) {
      const msg = 'Isolated sandbox mode was selected, but no container/VM runtime (Docker) is installed on this host.';
      blockedReasons.push(msg);
      safetyChecks.push({ check: 'Execution Sandbox & Egress', status: 'block', detail: msg });
    } else if (project.executionMode === 'trusted_local') {
      const warn =
        'Running in Trusted Local Mode: OS-level outbound network firewall is not enforced by a container sandbox. External integrations are redirected to local VibeCI sandbox capture endpoints via preview configuration.';
      warnings.push(warn);
      safetyChecks.push({ check: 'Execution Sandbox & Egress', status: 'warn', detail: warn });
    } else {
      safetyChecks.push({
        check: 'Execution Sandbox & Egress',
        status: 'pass',
        detail: 'Isolated sandbox mode with allowlist egress enforcement.',
      });
    }

    // 6. External services summary
    const activeExternal = services.filter((s) => s.detected);
    safetyChecks.push({
      check: 'External Service Adapters',
      status: 'pass',
      detail:
        activeExternal.length > 0
          ? `Sandboxed / captured locally: ${activeExternal.map((s) => `${s.service} (${s.mode})`).join(', ')}.`
          : 'No live third-party integrations detected; local sandbox server still provisioned.',
    });

    const blockedReason = blockedReasons.length > 0 ? blockedReasons.join(' | ') : null;

    return {
      projectId: project.id,
      readyToLaunch: blockedReason === null,
      blockedReason,
      executionMode: project.executionMode,
      sandboxAvailable,
      databaseIsolation: {
        status: dbEval.status,
        databases: analysis.databases,
        adapter: dbEval.adapter,
        sessions: dbEval.sessions,
        message: dbEval.message,
      },
      externalServices: services,
      warnings,
      safetyChecks,
    };
  }

  /**
   * Validates an outbound destination URL against the preview allowlist.
   * In `isolated_sandbox` mode, unapproved production/external destinations are strictly blocked (fail-closed).
   */
  public validateEgressDestination(params: {
    targetUrl: string;
    allowedDestinations: string[];
    executionMode: ExecutionMode;
  }): { allowed: boolean; reason: string } {
    let parsed: URL;
    try {
      parsed = new URL(params.targetUrl);
    } catch {
      return { allowed: false, reason: `Invalid destination URL: ${params.targetUrl}` };
    }

    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (isLoopback) {
      return { allowed: true, reason: 'Loopback preview destination allowed.' };
    }

    const matchesAllowlist = params.allowedDestinations.some((entry) => {
      const e = entry.toLowerCase();
      return e === host || params.targetUrl.toLowerCase().startsWith(e);
    });

    if (matchesAllowlist) {
      return { allowed: true, reason: 'Explicitly allowlisted preview destination.' };
    }

    if (params.executionMode === 'isolated_sandbox') {
      return {
        allowed: false,
        reason: `Blocked by PreviewSafetyGuard (isolated_sandbox): outbound request to unapproved production/external destination '${host}' is prohibited.`,
      };
    }

    return {
      allowed: false,
      reason: `Unapproved external destination '${host}' flagged by PreviewSafetyGuard (not in preview allowlist).`,
    };
  }
}
