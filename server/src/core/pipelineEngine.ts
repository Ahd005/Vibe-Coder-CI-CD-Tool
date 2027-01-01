import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PipelineRun, PipelineStage, PipelineStatus, StageStatus } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';
import type { ProjectManager } from './projectManager.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';

export type PipelineEventListener = (event: {
  type: 'run_started' | 'stage_updated' | 'log_chunk' | 'run_completed';
  projectId: string;
  runId: string;
  stageId?: string;
  payload: unknown;
}) => void;

export class PipelineEngine {
  private readonly listeners = new Set<PipelineEventListener>();
  private readonly runningTaskByRunId = new Map<string, string>();

  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly projects: ProjectManager,
    private readonly diagnostics: DiagnosticEngine
  ) {}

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
      summary: String(row.summary ?? ''),
    };
  }

  public async cancelRun(runId: string): Promise<boolean> {
    const taskId = this.runningTaskByRunId.get(runId);
    if (taskId) await this.processManager.cancelTask(taskId);
    const now = new Date().toISOString();
    await this.repo.transaction([
      {
        sql: "UPDATE pipeline_runs SET status = 'cancelled', ended_at = ?, summary = 'Cancelled by developer.' WHERE id = ? AND status = 'running'",
        params: [now, runId],
      },
      {
        sql: "UPDATE pipeline_stages SET status = 'cancelled', ended_at = ? WHERE run_id = ? AND status IN ('running', 'pending')",
        params: [now, runId],
      },
    ]);
    return true;
  }

  public async runPipeline(params: {
    projectId: string;
    trigger?: 'manual' | 'mcp' | 'retest';
    stageFilter?: Array<'install' | 'lint' | 'typecheck' | 'build' | 'test' | 'security' | 'readiness'>;
    approveInstall?: boolean;
  }): Promise<PipelineRun> {
    const project = await this.projects.reanalyseProject(params.projectId);
    this.permissions.validateExecutionMode(project.executionMode, this.processManager.sandboxAvailable);

    const analysis = project.analysis!;
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const runStartMs = Date.now();
    const trigger = params.trigger ?? 'manual';

    await this.diagnostics.resolveOpenIssuesForProject(project.id);

    await this.repo.run(
      `INSERT INTO pipeline_runs (id, project_id, status, trigger_source, git_branch, git_commit, started_at, summary)
       VALUES (?, ?, 'running', ?, ?, ?, ?, 'Pipeline started')`,
      [runId, project.id, trigger, project.gitBranch ?? null, project.gitCommit ?? null, startedAt]
    );

    type PlannedStage = {
      id: string;
      name: string;
      stageType: string;
      commandDescription: string;
      exec: () => Promise<{ status: StageStatus; exitCode: number | null; logs: string; summary: string; nextAction?: string }>;
    };

    const planned: PlannedStage[] = [];
    const allow = (t: 'install' | 'lint' | 'typecheck' | 'build' | 'test' | 'security' | 'readiness') =>
      !params.stageFilter || params.stageFilter.includes(t);

    if (allow('readiness')) {
      planned.push({
        id: crypto.randomUUID(),
        name: 'Environment & Execution Mode Check',
        stageType: 'env_check',
        commandDescription: 'Validate project manifests, execution mode, and .env references',
        exec: async () => {
          const lines: string[] = [
            `Project root: ${project.localPath}`,
            `Execution mode: ${project.executionMode} (container sandbox available: ${this.processManager.sandboxAvailable ? 'yes' : 'no — running under local OS user account'})`,
            `Detected stack: ${analysis.frameworks.join(', ') || 'Generic'} (${analysis.languages.join(', ') || 'Unknown'})`,
            `Primary stack first-class supported: ${analysis.primaryStackSupported ? 'Yes' : 'No (static analysis only)'}`,
            `Databases detected: ${analysis.databases.join(', ') || 'None'}`,
            `Env variables referenced (names only): ${analysis.envReferences.length ? analysis.envReferences.join(', ') : 'None'}`,
          ];
          if (analysis.missingConfigurations.length > 0) {
            lines.push('Advisory recommendations:');
            for (const mc of analysis.missingConfigurations) {
              lines.push(`  [${mc.severity}] ${mc.item} -> ${mc.recommendation}`);
            }
          }
          return {
            status: 'passed',
            exitCode: 0,
            logs: lines.join('\n'),
            summary: `Validated ${analysis.fileCount} files (mode: ${project.executionMode}).`,
          };
        },
      });
    }

    for (const cmd of analysis.detectedCommands) {
      if (cmd.stageType === 'start_backend' || cmd.stageType === 'start_frontend') continue;
      if (!allow(cmd.stageType)) continue;
      const stageId = crypto.randomUUID();
      planned.push({
        id: stageId,
        name: cmd.label,
        stageType: cmd.stageType,
        commandDescription: `${cmd.command} ${cmd.args.join(' ')}`,
        exec: async () => {
          if (cmd.requiresApproval) {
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
          this.runningTaskByRunId.set(runId, taskId);
          const res = await this.processManager.runCommand({
            taskId,
            command: cmd.command,
            args: cmd.args,
            cwd: cmd.cwd,
            env: { CI: 'true', NODE_ENV: cmd.stageType === 'test' ? 'test' : undefined },
            timeoutMs: 180_000,
            onChunk: (chunk) => {
              this.emit({ type: 'log_chunk', projectId: project.id, runId, stageId, payload: { chunk } });
            },
          });
          this.runningTaskByRunId.delete(runId);

          if (res.cancelled) {
            return { status: 'cancelled', exitCode: res.exitCode, logs: res.combined, summary: 'Stage cancelled by developer.' };
          }
          if (res.timedOut) {
            return {
              status: 'failed',
              exitCode: -1,
              logs: `${res.combined}\n[TIMEOUT] Command exceeded execution limit.`,
              summary: 'Command timed out.',
              nextAction: 'Check for hanging tests or servers that do not exit cleanly.',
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
            nextAction: passed ? undefined : 'Inspect diagnostic issues and use the Copy AI Fix Prompt button.',
          };
        },
      });
    }

    if (allow('security')) {
      planned.push({
        id: crypto.randomUUID(),
        name: 'Security & Secret Scan',
        stageType: 'security',
        commandDescription: 'Static secret scanner & dependency vulnerability check',
        exec: async () => {
          const findings = this.security.scanProjectSecrets(project.localPath);
          const logLines: string[] = [`Scanned project for hardcoded secrets: ${findings.length} finding(s).`];
          for (const f of findings) {
            logLines.push(`  [${f.severity}] ${f.filePath}:${f.line} (${f.rule}) -> ${f.snippet}`);
          }
          if (findings.length > 0) {
            await this.diagnostics.recordSecretFindings(project.id, runId, findings);
          }

          let vulnCount = 0;
          if (fs.existsSync(path.join(project.localPath, 'package-lock.json'))) {
            const auditRes = await this.processManager.runCommand({
              taskId: `audit-${runId}`,
              command: 'npm',
              args: ['audit', '--json', '--audit-level=high'],
              cwd: project.localPath,
              timeoutMs: 30_000,
            });
            try {
              const parsed = JSON.parse(auditRes.stdout || '{}');
              const meta = parsed?.metadata?.vulnerabilities;
              if (meta) {
                vulnCount = Number(meta.high ?? 0) + Number(meta.critical ?? 0);
                logLines.push(
                  `Dependency audit: critical=${meta.critical ?? 0}, high=${meta.high ?? 0}, moderate=${meta.moderate ?? 0}, low=${meta.low ?? 0}`
                );
              }
            } catch {
              logLines.push('Dependency audit: unavailable offline.');
            }
          } else {
            logLines.push('Dependency audit: no package-lock.json present (skipped npm audit).');
          }

          const hasCriticalSecrets = findings.some((f) => f.severity === 'Critical' || f.severity === 'High');
          const passed = !hasCriticalSecrets && vulnCount === 0;
          return {
            status: passed ? 'passed' : 'failed',
            exitCode: passed ? 0 : 1,
            logs: logLines.join('\n'),
            summary: passed
              ? 'No exposed secrets or high/critical dependency vulnerabilities found.'
              : `Found ${findings.length} secret finding(s) and ${vulnCount} high/critical vulnerability(ies).`,
            nextAction: passed ? undefined : 'Remove exposed secrets or upgrade vulnerable dependencies before deploying.',
          };
        },
      });
    }

    await this.repo.transaction(
      planned.map((s, idx) => ({
        sql: `INSERT INTO pipeline_stages (id, run_id, sort_order, name, stage_type, status, command_description)
              VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        params: [s.id, runId, idx, s.name, s.stageType, s.commandDescription],
      }))
    );

    this.emit({ type: 'run_started', projectId: project.id, runId, payload: { stageCount: planned.length } });

    let overallStatus: PipelineStatus = 'passed';
    const failedStageNames: string[] = [];

    for (const s of planned) {
      const currentRun = await this.repo.get('SELECT status FROM pipeline_runs WHERE id = ?', [runId]);
      if (currentRun?.status === 'cancelled') {
        overallStatus = 'cancelled';
        break;
      }

      const stStart = new Date().toISOString();
      const stMs = Date.now();
      await this.repo.run("UPDATE pipeline_stages SET status = 'running', started_at = ? WHERE id = ?", [stStart, s.id]);
      this.emit({ type: 'stage_updated', projectId: project.id, runId, stageId: s.id, payload: { status: 'running', name: s.name } });

      const result = await s.exec();
      const stEnd = new Date().toISOString();
      const stDur = Date.now() - stMs;
      const maskedLogs = this.security.maskSecrets(result.logs);
      const errCount = result.status === 'failed' ? Math.max(1, (maskedLogs.match(/\berror\b/gi) || []).length) : 0;
      const warnCount = (maskedLogs.match(/\bwarn(?:ing)?\b/gi) || []).length;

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
          s.id,
        ]
      );

      this.emit({
        type: 'stage_updated',
        projectId: project.id,
        runId,
        stageId: s.id,
        payload: { status: result.status, name: s.name, summary: result.summary, durationMs: stDur },
      });

      if (result.status === 'failed') {
        overallStatus = 'failed';
        failedStageNames.push(s.name);
        if (s.stageType !== 'security') {
          const fullRun = (await this.getRun(runId))!;
          const fullStage = fullRun.stages.find((st) => st.id === s.id)!;
          await this.diagnostics.diagnoseFailedStage(project.id, runId, fullStage);
        }
      } else if (result.status === 'cancelled') {
        overallStatus = 'cancelled';
        break;
      }
    }

    const endedAt = new Date().toISOString();
    const totalMs = Date.now() - runStartMs;
    const summary =
      overallStatus === 'passed'
        ? `All ${planned.length} pipeline stage(s) passed in ${(totalMs / 1000).toFixed(2)}s.`
        : overallStatus === 'cancelled'
        ? 'Pipeline cancelled by developer.'
        : `Pipeline failed in: ${failedStageNames.join(', ')}.`;

    await this.repo.run('UPDATE pipeline_runs SET status = ?, ended_at = ?, duration_ms = ?, summary = ? WHERE id = ?', [
      overallStatus,
      endedAt,
      totalMs,
      summary,
      runId,
    ]);

    await this.repo.insertAudit(
      trigger === 'mcp' ? 'mcp' : 'user',
      'pipeline.run',
      project.id,
      overallStatus === 'passed' ? 'succeeded' : 'failed',
      `Run ${runId}: ${summary}`
    );

    const finalRun = (await this.getRun(runId))!;
    this.emit({ type: 'run_completed', projectId: project.id, runId, payload: { status: overallStatus, summary } });
    return finalRun;
  }
}
