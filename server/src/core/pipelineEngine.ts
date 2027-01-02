import crypto from 'node:crypto';
import type {
  NetworkMode,
  PipelineRun,
  PipelineStage,
  PipelineStatus,
  SecurityScanReport,
  StageStatus,
} from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { LocalSecurityScanner } from '../security/localSecurityScanner.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';
import { PipelinePlanner, type PlannedStageNode, type StageFilterKey } from './pipelinePlanner.js';

export type PipelineEventListener = (event: {
  type: 'run_started' | 'stage_updated' | 'log_chunk' | 'run_completed';
  projectId: string;
  runId: string;
  stageId?: string;
  payload: unknown;
}) => void;

export class PipelineEngine {
  private readonly listeners = new Set<PipelineEventListener>();
  private readonly runningTasksByRunId = new Map<string, Set<string>>();
  public readonly planner = new PipelinePlanner();
  private lastSecurityReportByProject = new Map<string, SecurityScanReport>();

  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine,
    private readonly securityScanner: LocalSecurityScanner,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly diagnostics: DiagnosticEngine
  ) {}

  public getLastSecurityReport(projectId: string): SecurityScanReport | null {
    return this.lastSecurityReportByProject.get(projectId) ?? null;
  }

  public subscribe(listener: PipelineEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: Parameters<PipelineEventListener>[0]): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // ignore closed SSE subscribers
      }
    }
  }

  public async listRuns(projectId?: string, limit = 25): Promise<PipelineRun[]> {
    const rows = projectId
      ? await this.repo.all('SELECT * FROM pipeline_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?', [projectId, limit])
      : await this.repo.all('SELECT * FROM pipeline_runs ORDER BY started_at DESC LIMIT ?', [limit]);
    return await Promise.all(rows.map((r) => this.hydrateRun(r)));
  }

  public async getRun(runId: string): Promise<PipelineRun | null> {
    const row = await this.repo.get('SELECT * FROM pipeline_runs WHERE id = ?', [runId]);
    return row ? await this.hydrateRun(row) : null;
  }

  private async hydrateRun(row: Record<string, unknown>): Promise<PipelineRun> {
    const stageRows = await this.repo.all('SELECT * FROM pipeline_stages WHERE run_id = ? ORDER BY sort_order ASC', [String(row.id)]);
    const stages: PipelineStage[] = stageRows.map((s) => ({
      id: String(s.id),
      runId: String(s.run_id),
      componentId: s.component_id ? String(s.component_id) : null,
      dependencies: s.dependencies_json ? (JSON.parse(String(s.dependencies_json)) as string[]) : [],
      name: String(s.name),
      stageType: String(s.stage_type),
      status: s.status as StageStatus,
      commandDescription: String(s.command_description),
      startedAt: s.started_at ? String(s.started_at) : null,
      endedAt: s.ended_at ? String(s.ended_at) : null,
      durationMs: s.duration_ms != null ? Number(s.duration_ms) : null,
      exitCode: s.exit_code != null ? Number(s.exit_code) : null,
      outputSummary: String(s.output_summary ?? ''),
      logs: String(s.logs ?? ''),
      errorCount: Number(s.error_count ?? 0),
      warningCount: Number(s.warning_count ?? 0),
      suggestedNextAction: s.suggested_next_action ? String(s.suggested_next_action) : null,
    }));

    let gaps: string[] = [];
    let dag: PipelineRun['dag'] = [];
    try {
      if (row.gaps_json) gaps = JSON.parse(String(row.gaps_json)) as string[];
      if (row.dag_json) dag = JSON.parse(String(row.dag_json)) as PipelineRun['dag'];
    } catch {
      // ignore legacy rows
    }

    return {
      id: String(row.id),
      projectId: String(row.project_id),
      status: row.status as PipelineStatus,
      trigger: row.trigger_source as 'manual' | 'mcp' | 'retest',
      gitBranch: row.git_branch ? String(row.git_branch) : null,
      gitCommit: row.git_commit ? String(row.git_commit) : null,
      startedAt: String(row.started_at),
      endedAt: row.ended_at ? String(row.ended_at) : null,
      durationMs: row.duration_ms != null ? Number(row.duration_ms) : null,
      stages,
      gaps,
      dag,
      summary: String(row.summary ?? ''),
    };
  }

  public async cancelRun(runId: string): Promise<boolean> {
    const tasks = this.runningTasksByRunId.get(runId);
    if (tasks) {
      for (const taskId of tasks) await this.processManager.cancelTask(taskId);
    }
    const now = new Date().toISOString();
    await this.repo.transaction([
      {
        sql: "UPDATE pipeline_runs SET status = 'cancelled', ended_at = ?, summary = 'Cancelled by developer.' WHERE id = ? AND status = 'running'",
        params: [now, runId],
      },
      {
        sql: "UPDATE pipeline_stages SET status = 'cancelled', ended_at = ? WHERE run_id = ? AND status IN ('running', 'pending', 'queued')",
        params: [now, runId],
      },
    ]);
    return true;
  }

  public async runPipeline(params: {
    projectId: string;
    trigger?: 'manual' | 'mcp' | 'retest';
    stageFilter?: StageFilterKey[];
    approveInstall?: boolean;
    networkMode?: NetworkMode;
    toolchainOverrides?: Record<string, boolean>;
  }): Promise<PipelineRun> {
    const project = await this.projects.reanalyseProject(params.projectId, params.toolchainOverrides);
    this.permissions.validateExecutionMode(project.executionMode, this.processManager.sandboxAvailable);

    const analysis = project.analysis!;
    const networkMode: NetworkMode = params.networkMode ?? project.config?.networkMode ?? 'local';
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const runStartMs = Date.now();
    const trigger = params.trigger ?? 'manual';

    await this.diagnostics.resolveOpenIssuesForProject(project.id);

    const plan = this.planner.plan({
      project,
      analysis,
      stageFilter: params.stageFilter,
      networkMode,
      sandboxAvailable: this.processManager.sandboxAvailable,
    });

    await this.repo.run(
      `INSERT INTO pipeline_runs (id, project_id, status, trigger_source, git_branch, git_commit, started_at, summary, dag_json, gaps_json)
       VALUES (?, ?, 'running', ?, ?, ?, ?, 'Pipeline started', ?, '[]')`,
      [runId, project.id, trigger, project.gitBranch ?? null, project.gitCommit ?? null, startedAt, JSON.stringify(plan.dag)]
    );

    await this.repo.transaction(
      plan.stages.map((s, idx) => ({
        sql: `INSERT INTO pipeline_stages (id, run_id, sort_order, component_id, dependencies_json, name, stage_type, status, command_description)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
        params: [s.id, runId, idx, s.componentId, JSON.stringify(s.dependencies), s.name, s.stageType, s.commandDescription],
      }))
    );

    this.emit({ type: 'run_started', projectId: project.id, runId, payload: { stageCount: plan.stages.length, dag: plan.dag } });
    this.runningTasksByRunId.set(runId, new Set());

    const completedStatus = new Map<string, StageStatus>();
    const failedStageNames: string[] = [];
    const gaps: string[] = [];
    let cancelled = false;

    const executeNode = async (
      node: PlannedStageNode
    ): Promise<{ status: StageStatus; exitCode: number | null; logs: string; summary: string; nextAction?: string }> => {
      // Missing/inapplicable stages should always report their true status (not hidden behind prerequisite blocking)
      if (node.precomputedStatus === 'not_configured' || node.precomputedStatus === 'not_applicable') {
        return {
          status: node.precomputedStatus,
          exitCode: null,
          logs: node.precomputedLogs ?? '',
          summary: node.precomputedSummary ?? node.precomputedStatus,
          nextAction: node.precomputedNextAction,
        };
      }

      // Check failed/blocked dependencies first
      for (const depId of node.dependencies) {
        const depSt = completedStatus.get(depId);
        if (depSt === 'failed' || depSt === 'blocked' || depSt === 'unavailable' || depSt === 'cancelled') {
          return {
            status: 'blocked',
            exitCode: null,
            logs: `Blocked because prerequisite stage ${depId.slice(0, 8)} finished with status '${depSt}'.`,
            summary: `Blocked by prerequisite (${depSt}).`,
            nextAction: 'Resolve the prerequisite stage first and retry.',
          };
        }
      }

      if (node.precomputedStatus) {
        return {
          status: node.precomputedStatus,
          exitCode: null,
          logs: node.precomputedLogs ?? '',
          summary: node.precomputedSummary ?? node.precomputedStatus,
          nextAction: node.precomputedNextAction,
        };
      }

      if (node.stageType === 'env_check') {
        const profile = analysis.profile;
        const lines: string[] = [
          `Project root: ${project.localPath}`,
          `Execution mode: ${project.executionMode} (${project.executionMode === 'isolated_sandbox' ? 'Docker container isolation' : 'Host child process — NOT an OS sandbox'}; Docker available: ${this.processManager.sandboxAvailable ? 'yes' : 'no'})`,
          `Network mode: ${networkMode}${networkMode === 'strict_offline' && project.executionMode === 'trusted_local' ? ' (offline package-manager env vars enforced; OS-level network egress block requires Docker isolated_sandbox)' : ''}`,
          `Architecture: ${profile?.architecture.primary ?? 'unknown'} | Domain hint: ${profile?.businessDomain.primary ?? 'generic'}`,
          `Components: ${(profile?.components ?? []).map((c) => `${c.name}[${c.adapterId}:${c.supportStatus}]`).join(', ') || 'none'}`,
          `Databases: ${analysis.databases.join(', ') || 'None'}`,
        ];
        if (analysis.missingConfigurations.length > 0) {
          lines.push('Advisory recommendations:');
          for (const mc of analysis.missingConfigurations) lines.push(`  [${mc.severity}] ${mc.item} -> ${mc.recommendation}`);
        }
        return {
          status: 'passed',
          exitCode: 0,
          logs: lines.join('\n'),
          summary: `Validated ${analysis.fileCount} files across ${profile?.components.length ?? 0} component(s) (${project.executionMode}, ${networkMode}).`,
        };
      }

      if (node.stageType === 'security') {
        const secReport = await this.securityScanner.scanProject({
          projectRoot: project.localPath,
          analysis,
          networkMode,
          runId,
        });
        this.lastSecurityReportByProject.set(project.id, secReport);
        const secretFindings = this.security.scanProjectSecrets(project.localPath);
        if (secretFindings.length > 0) {
          await this.diagnostics.recordSecretFindings(project.id, runId, secretFindings);
        }

        const logLines = [
          `Security scan mode: ${secReport.networkMode} | Coverage: ${secReport.coverageStatus}`,
          ...secReport.scanners.map((sc) => `  [${sc.status.toUpperCase()}] ${sc.scannerId} (${sc.ecosystem}, cache=${sc.cacheFreshness}): ${sc.summary}`),
        ];

        for (const g of secReport.gaps) gaps.push(g);

        const st: StageStatus =
          secReport.overallStatus === 'failed'
            ? 'failed'
            : secReport.overallStatus === 'passed_with_gaps' || secReport.overallStatus === 'incomplete'
            ? 'unavailable'
            : 'passed';

        return {
          status: st,
          exitCode: st === 'failed' ? 1 : st === 'passed' ? 0 : null,
          logs: logLines.join('\n'),
          summary: secReport.summary,
          nextAction:
            st === 'failed'
              ? 'Remove exposed secrets or fix high/critical vulnerabilities before deploying.'
              : st === 'unavailable'
              ? 'Refresh local vulnerability cache or install ecosystem scanner for complete coverage.'
              : undefined,
        };
      }

      const cmd = node.command!;
      if (node.stageType === 'install' && networkMode === 'strict_offline') {
        return {
          status: 'blocked',
          exitCode: null,
          logs: `Dependency installation (${cmd.command} ${cmd.args.join(' ')}) blocked because project is in strict_offline mode.`,
          summary: 'Blocked in strict_offline mode (dependency install requires network registry).',
          nextAction: 'Switch networkMode to local or pre-populate local dependency cache before installing.',
        };
      }
      if (node.requiresApproval) {
        try {
          await this.permissions.requireExplicitApproval({
            action: 'install_dependencies',
            actor: trigger === 'mcp' ? 'mcp' : 'user',
            projectId: project.id,
            approvedByUser: Boolean(params.approveInstall),
            details: `${cmd.command} ${cmd.args.join(' ')} in ${cmd.cwd}`,
          });
        } catch (err) {
          return {
            status: 'skipped',
            exitCode: null,
            logs: String((err as Error).message),
            summary: 'Skipped pending explicit developer approval to install dependencies.',
            nextAction: 'Approve dependency installation and re-run pipeline.',
          };
        }
      }

      const taskId = `stage-${runId}-${cmd.id}`;
      this.runningTasksByRunId.get(runId)?.add(taskId);
      const res = await this.processManager.runCommand({
        taskId,
        command: cmd.command,
        args: cmd.args,
        cwd: cmd.cwd,
        env: { CI: 'true', NODE_ENV: cmd.stageType === 'test' ? 'test' : undefined },
        executionMode: project.executionMode,
        networkMode,
        timeoutMs: 180_000,
        onChunk: (chunk) => {
          this.emit({ type: 'log_chunk', projectId: project.id, runId, stageId: node.id, payload: { chunk } });
        },
      });
      this.runningTasksByRunId.get(runId)?.delete(taskId);

      if (res.cancelled) {
        return { status: 'cancelled', exitCode: res.exitCode, logs: res.combined, summary: 'Stage cancelled by developer.' };
      }
      if (res.timedOut) {
        return {
          status: 'failed',
          exitCode: -1,
          logs: `${res.combined}\n[TIMEOUT] Command exceeded execution limit.`,
          summary: 'Command timed out.',
          nextAction: 'Check for hanging tests or processes that do not exit cleanly.',
        };
      }
      const passed = res.exitCode === 0;
      return {
        status: passed ? 'passed' : 'failed',
        exitCode: res.exitCode,
        logs: res.combined || '(no output)',
        summary: passed
          ? `Completed successfully in ${(res.durationMs / 1000).toFixed(2)}s.`
          : `Exited with code ${res.exitCode} after ${(res.durationMs / 1000).toFixed(2)}s.`,
        nextAction: passed ? undefined : 'Inspect diagnostic issues and use Copy Fix Prompt.',
      };
    };

    // Execute DAG in topological waves (parallelizing independent safe stages!)
    const remaining = new Map<string, PlannedStageNode>(plan.stages.map((s) => [s.id, s]));

    while (remaining.size > 0 && !cancelled) {
      const currentRun = await this.repo.get('SELECT status FROM pipeline_runs WHERE id = ?', [runId]);
      if (currentRun?.status === 'cancelled') {
        cancelled = true;
        break;
      }

      const readyNodes = Array.from(remaining.values()).filter((n) =>
        n.dependencies.every((depId) => completedStatus.has(depId))
      );
      if (readyNodes.length === 0) break;

      // Batch parallel-safe nodes together; run non-parallel nodes individually
      const batch = readyNodes[0].parallelSafe ? readyNodes.filter((n) => n.parallelSafe).slice(0, 4) : [readyNodes[0]];

      await Promise.all(
        batch.map(async (node) => {
          remaining.delete(node.id);
          const stStart = new Date().toISOString();
          const stMs = Date.now();
          await this.repo.run("UPDATE pipeline_stages SET status = 'running', started_at = ? WHERE id = ?", [stStart, node.id]);
          this.emit({ type: 'stage_updated', projectId: project.id, runId, stageId: node.id, payload: { status: 'running', name: node.name } });

          const result = await executeNode(node);
          const stEnd = new Date().toISOString();
          const stDur = Date.now() - stMs;
          const maskedLogs = this.security.maskSecrets(result.logs);
          const errCount = result.status === 'failed' ? Math.max(1, (maskedLogs.match(/\berror\b/gi) || []).length) : 0;
          const warnCount = (maskedLogs.match(/\bwarn(?:ing)?\b/gi) || []).length;

          completedStatus.set(node.id, result.status);

          await this.repo.run(
            `UPDATE pipeline_stages SET status = ?, ended_at = ?, duration_ms = ?, exit_code = ?,
             output_summary = ?, logs = ?, error_count = ?, warning_count = ?, suggested_next_action = ?
             WHERE id = ?`,
            [
              result.status,
              stEnd,
              stDur,
              result.exitCode,
              result.summary,
              maskedLogs,
              errCount,
              warnCount,
              result.nextAction ?? null,
              node.id,
            ]
          );

          this.emit({
            type: 'stage_updated',
            projectId: project.id,
            runId,
            stageId: node.id,
            payload: { status: result.status, name: node.name, summary: result.summary, durationMs: stDur },
          });

          if (result.status === 'failed') {
            failedStageNames.push(node.name);
            if (node.stageType !== 'security') {
              const fullRun = (await this.getRun(runId))!;
              const fullStage = fullRun.stages.find((st) => st.id === node.id)!;
              await this.diagnostics.diagnoseFailedStage(project.id, runId, fullStage);
            }
          } else if (result.status === 'cancelled') {
            cancelled = true;
          } else if (
            node.mandatory &&
            (result.status === 'not_configured' || result.status === 'unavailable' || result.status === 'blocked')
          ) {
            gaps.push(`${node.name}: ${result.status} (${result.summary})`);
          }
        })
      );
    }

    this.runningTasksByRunId.delete(runId);

    const uniqueGaps = Array.from(new Set(gaps));
    let overallStatus: PipelineStatus = 'passed';
    if (cancelled) overallStatus = 'cancelled';
    else if (failedStageNames.length > 0) overallStatus = 'failed';
    else if (uniqueGaps.length > 0) overallStatus = 'passed_with_gaps';

    const endedAt = new Date().toISOString();
    const totalMs = Date.now() - runStartMs;
    const summary =
      overallStatus === 'passed'
        ? `All ${plan.stages.length} applicable pipeline stage(s) passed in ${(totalMs / 1000).toFixed(2)}s.`
        : overallStatus === 'passed_with_gaps'
        ? `Executed stages passed in ${(totalMs / 1000).toFixed(2)}s, but ${uniqueGaps.length} verification gap(s) remain (${uniqueGaps[0]}).`
        : overallStatus === 'cancelled'
        ? 'Pipeline cancelled by developer.'
        : `Pipeline failed in: ${failedStageNames.join(', ')}.`;

    await this.repo.run(
      'UPDATE pipeline_runs SET status = ?, ended_at = ?, duration_ms = ?, summary = ?, gaps_json = ? WHERE id = ?',
      [overallStatus, endedAt, totalMs, summary, JSON.stringify(uniqueGaps), runId]
    );

    await this.repo.insertAudit(
      trigger === 'mcp' ? 'mcp' : 'user',
      'pipeline.run',
      project.id,
      overallStatus === 'passed' || overallStatus === 'passed_with_gaps' ? 'succeeded' : 'failed',
      `Run ${runId} (${overallStatus}): ${summary}`
    );

    const finalRun = (await this.getRun(runId))!;
    this.emit({ type: 'run_completed', projectId: project.id, runId, payload: { status: overallStatus, summary, gaps: uniqueGaps } });
    return finalRun;
  }
}
