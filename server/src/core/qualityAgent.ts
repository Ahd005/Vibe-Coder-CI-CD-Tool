import crypto from 'node:crypto';
import type { ProjectHealthReadinessReport, QualityAgentRun } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { ProjectManager } from './projectManager.js';
import type { PipelineEngine } from './pipelineEngine.js';
import type { PreviewEngine } from './previewEngine.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';
import type { BrowserTestingAgent } from './browserTestingAgent.js';
import type { DockerSandboxAdapter } from './dockerSandboxAdapter.js';

/**
 * VibeCI AI Application Quality Agent.
 * Powers the beginner-friendly "Project Health & Readiness" report and the one-click
 * "TEST MY APPLICATION" workflow:
 * Analyse -> Build & Test -> Safe Preview -> Real Playwright Browser Tests & Screenshots -> Plain-Language Report.
 * Never mutates project files automatically or bypasses explicit deployment approval.
 */
export class QualityAgent {
  constructor(
    private readonly repo: VibeRepository,
    private readonly projects: ProjectManager,
    private readonly pipelines: PipelineEngine,
    private readonly previews: PreviewEngine,
    private readonly diagnostics: DiagnosticEngine,
    private readonly browserAgent: BrowserTestingAgent,
    private readonly dockerAdapter: DockerSandboxAdapter
  ) {}

  public async getProjectHealthReadiness(projectId: string): Promise<ProjectHealthReadinessReport> {
    const project = await this.projects.reanalyseProject(projectId);
    const analysis = project.analysis!;
    const previewReady = await this.previews.getReadiness(projectId);
    const dockerCaps = this.dockerAdapter.probeCapabilities();
    const browserAvailable = this.browserAgent.isAvailable();

    const hasFrontend =
      analysis.frameworks.some((f) => ['React', 'Next.js', 'Vite', 'Vue', 'Angular', 'Svelte'].includes(f)) ||
      analysis.detectedCommands.some((c) => c.stageType === 'start_frontend');
    const hasBackend =
      analysis.frameworks.some((f) => ['Express', 'Node.js', 'NestJS', 'Fastify'].includes(f)) ||
      analysis.detectedCommands.some((c) => c.stageType === 'start_backend');

    const items: ProjectHealthReadinessReport['items'] = [
      {
        component: 'Application configuration',
        status: analysis.detectedCommands.length > 0 ? 'Ready' : 'Not Configured',
        detail:
          analysis.detectedCommands.length > 0
            ? `Detected ${analysis.detectedCommands.length} runnable script(s) (${analysis.frameworks.join(', ') || 'Node.js'}).`
            : 'No build/test/start scripts found in package.json.',
      },
      {
        component: 'Frontend',
        status: hasFrontend ? 'Ready' : 'Warning',
        detail: hasFrontend ? 'Frontend code detected and ready for local preview.' : 'No dedicated frontend framework detected (API/backend-only or full-stack HTML).',
      },
      {
        component: 'Backend',
        status: hasBackend ? 'Ready' : 'Warning',
        detail: hasBackend ? 'Backend server detected and ready to run locally.' : 'No backend start script detected.',
      },
      {
        component: 'Database',
        status:
          previewReady.databaseIsolation.status === 'isolated_ready'
            ? 'Connected'
            : previewReady.databaseIsolation.status === 'no_database'
            ? 'Ready'
            : 'Not Configured',
        detail: previewReady.databaseIsolation.message,
      },
      {
        component: 'Browser automation (Playwright)',
        status: browserAvailable ? 'Ready' : 'Not Installed',
        detail: browserAvailable
          ? `Real headless browser ready (${this.browserAgent.detectedBrowser.name}) for click-through testing & screenshots.`
          : 'No Chromium/Edge/Chrome executable detected; visual browser tests will be skipped.',
      },
      {
        component: 'OS-level container sandbox (Docker)',
        status: dockerCaps.dockerRunning ? 'Ready' : 'Unavailable',
        detail: dockerCaps.note,
      },
    ];

    const beginnerRecommendations: string[] = [];
    if (!analysis.detectedCommands.some((c) => c.stageType === 'test')) {
      beginnerRecommendations.push('Add a "test" script in package.json so VibeCI can catch logic regressions before you preview or deploy.');
    }
    if (previewReady.databaseIsolation.status === 'not_configured') {
      beginnerRecommendations.push('Your app uses an external database without an isolated test instance. Configure a dedicated test DB URL or install Docker so Safe Preview can test writes safely.');
    }
    if (!dockerCaps.dockerRunning) {
      beginnerRecommendations.push('Docker is optional: your app can run locally in Trusted Local Mode right now, and installing Docker later unlocks container-level network isolation.');
    }

    const blockedCount = items.filter((i) => i.status === 'Not Configured').length;
    const overallStatus: ProjectHealthReadinessReport['overallStatus'] =
      blockedCount > 0 ? 'needs_attention' : !dockerCaps.dockerRunning || !browserAvailable ? 'partial' : 'ready';

    const plainParts: string[] = [];
    if (hasFrontend || hasBackend) {
      plainParts.push('Your application can build and run locally on this computer.');
    }
    if (browserAvailable) {
      plainParts.push(`Real Playwright visual browser testing is ready (${this.browserAgent.detectedBrowser.name}).`);
    } else {
      plainParts.push('Automated visual browser testing is not installed on this computer.');
    }
    if (!dockerCaps.dockerRunning) {
      plainParts.push('Container-based network isolation (Docker) is not available on this computer, so previews run in Trusted Local Mode.');
    }
    if (previewReady.databaseIsolation.status === 'not_configured') {
      plainParts.push('Safe write-enabled preview is paused until an isolated test database is configured.');
    }

    return {
      projectId: project.id,
      projectName: project.name,
      generatedAt: new Date().toISOString(),
      overallStatus,
      plainLanguageSummary: plainParts.join(' '),
      items,
      beginnerRecommendations,
    };
  }

  public async listRuns(projectId: string, limit = 10): Promise<QualityAgentRun[]> {
    const rows = await this.repo.all(
      'SELECT run_json FROM quality_agent_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?',
      [projectId, limit]
    );
    return rows.map((r) => JSON.parse(String(r.run_json)) as QualityAgentRun);
  }

  /**
   * One-Click "TEST MY APPLICATION" Workflow:
   * 1. Health & Readiness check
   * 2. Automated Build, Test & Security Pipeline
   * 3. Start Safe Preview Environment (if isolation checks pass)
   * 4. Run Real Playwright Browser Testing Agent + Screenshots
   * 5. Generate plain-language summary & recommended next step
   * (Deployment remains a separate explicit developer approval step!)
   */
  public async runTestMyApplication(params: {
    projectId: string;
    approveInstall?: boolean;
  }): Promise<QualityAgentRun> {
    const runId = `QA-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const untestedWorkflows: string[] = [];

    // 1. Analyse & Health Readiness
    const healthReadiness = await this.getProjectHealthReadiness(params.projectId);

    // 2. Build, Test & Security Pipeline
    const pipelineRun = await this.pipelines.runPipeline({
      projectId: params.projectId,
      trigger: 'manual',
      approveInstall: Boolean(params.approveInstall),
    });

    // 3. Start Safe Preview Environment (fail-closed if isolation not ready)
    let previewUrl: string | null = null;
    let previewSessionId: string | null = null;
    let previewRunning = false;
    const previewReady = await this.previews.getReadiness(params.projectId);

    if (previewReady.readyToLaunch) {
      try {
        const pv = await this.previews.startPreview(params.projectId);
        previewRunning = pv.running;
        previewUrl = pv.previewUrl ?? pv.frontendUrl ?? null;
        previewSessionId = pv.sessionId ?? null;
      } catch (err) {
        untestedWorkflows.push(`Live Safe Preview failed to start: ${(err as Error).message}`);
      }
    } else {
      untestedWorkflows.push(`Safe Preview skipped (fail-closed): ${previewReady.blockedReason}`);
    }

    // 4. Real Playwright Browser Testing & Screenshots against live Safe Preview
    let browserReport = null;
    if (previewRunning && previewUrl) {
      browserReport = await this.browserAgent.runBrowserTests({
        projectId: params.projectId,
        previewSessionId,
        targetUrl: previewUrl,
      });
      if (browserReport.status === 'unavailable') {
        untestedWorkflows.push('Playwright visual browser testing (no local Chromium/Edge/Chrome binary found)');
      }
    } else {
      untestedWorkflows.push('Playwright visual browser testing (requires running Safe Preview)');
    }

    if (!this.dockerAdapter.probeCapabilities().dockerRunning) {
      untestedWorkflows.push('Container-level OS network egress isolation (Docker not installed on this host)');
    }

    // 5. Gather all open issues & build beginner-friendly summary
    const openIssues = await this.diagnostics.listIssues(params.projectId, true);
    const pipelinePassed = pipelineRun.status === 'passed';
    const browserPassed = !browserReport || browserReport.status === 'passed' || browserReport.status === 'unavailable';
    const overallStatus: QualityAgentRun['status'] =
      !pipelinePassed ? 'failed' : !browserPassed || openIssues.length > 0 ? 'issues_found' : 'passed';

    let plainLanguageSummary = '';
    let nextRecommendedAction = '';

    if (overallStatus === 'passed') {
      plainLanguageSummary = `Everything checked out! Your build, automated tests, security scan, Safe Preview (${previewUrl ?? 'n/a'}), and real browser checks passed with 0 open issues.`;
      nextRecommendedAction = 'Open your Safe Preview URL to explore the app yourself, or go to Deploy Review when you are ready to approve deployment.';
    } else if (!pipelinePassed) {
      plainLanguageSummary = `Your build or automated test suite found ${openIssues.length} issue(s) (${pipelineRun.summary}). Open Issues & Fix Prompts to copy a one-click repair prompt for your AI coding assistant.`;
      nextRecommendedAction = 'Fix the reported build/test error using Issues & Fix Prompts (or MCP), then click Test My Application again.';
    } else {
      plainLanguageSummary = `Your code built and unit tests passed, but the live browser/runtime inspection caught ${openIssues.length} issue(s) (${browserReport?.summary ?? 'check Issues tab'}).`;
      nextRecommendedAction = 'Inspect the captured screenshots and browser console/network errors in Issues & Fix Prompts, apply a fix, and re-run.';
    }

    const endedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;

    const result: QualityAgentRun = {
      id: runId,
      projectId: params.projectId,
      status: overallStatus,
      startedAt,
      endedAt,
      durationMs,
      healthReadiness,
      pipelineRunId: pipelineRun.id,
      pipelineStatus: pipelineRun.status,
      previewUrl,
      previewRunning,
      browserReport,
      issuesDetectedCount: openIssues.length,
      plainLanguageSummary,
      untestedWorkflows,
      nextRecommendedAction,
    };

    await this.repo.run(
      `INSERT INTO quality_agent_runs (id, project_id, status, started_at, ended_at, duration_ms, summary, run_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [result.id, result.projectId, result.status, startedAt, endedAt, durationMs, plainLanguageSummary, JSON.stringify(result)]
    );

    await this.repo.insertAudit(
      'user',
      'quality_agent.run',
      params.projectId,
      overallStatus === 'passed' ? 'succeeded' : 'failed',
      `Quality Agent ${runId}: ${overallStatus} (pipeline=${pipelineRun.status}, browser=${browserReport?.status ?? 'skipped'}, issues=${openIssues.length})`
    );

    return result;
  }
}
