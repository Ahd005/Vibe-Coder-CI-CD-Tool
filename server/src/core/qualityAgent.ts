import crypto from 'node:crypto';
import type {
  DomainPackId,
  NetworkMode,
  ProjectHealthReadinessReport,
  QualityAgentRun,
  QualityVerificationBreakdown,
  VerificationDimensionStatus,
  WorkflowExecutionResult,
} from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { ProjectManager } from './projectManager.js';
import type { PipelineEngine } from './pipelineEngine.js';
import type { PreviewEngine } from './previewEngine.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';
import type { BrowserTestingAgent } from './browserTestingAgent.js';
import type { DockerSandboxAdapter } from './dockerSandboxAdapter.js';
import type { ApplicationTestingEngine } from './applicationTestingEngine.js';
import type { WorkflowTestingEngine } from './workflowTestingEngine.js';

/**
 * VibeCI Application Quality Agent (Anti-False-Green Edition).
 * Never treats missing tests, unavailable browsers, blocked previews, incomplete security scanners,
 * or unexecuted mandatory workflows as PASSED.
 * Aggregates honestly into: 'passed' | 'passed_with_gaps' | 'issues_found' | 'failed'.
 */
export class QualityAgent {
  constructor(
    private readonly repo: VibeRepository,
    private readonly projects: ProjectManager,
    private readonly pipelines: PipelineEngine,
    private readonly previews: PreviewEngine,
    private readonly diagnostics: DiagnosticEngine,
    private readonly browserAgent: BrowserTestingAgent,
    private readonly dockerAdapter: DockerSandboxAdapter,
    private readonly appTester: ApplicationTestingEngine,
    private readonly workflowTester: WorkflowTestingEngine
  ) {}

  public async getProjectHealthReadiness(projectId: string): Promise<ProjectHealthReadinessReport> {
    const project = await this.projects.reanalyseProject(projectId);
    const analysis = project.analysis!;
    const profile = analysis.profile;
    const previewReady = await this.previews.getReadiness(projectId);
    const dockerCaps = this.dockerAdapter.probeCapabilities();
    const browserAvailable = this.browserAgent.isAvailable();

    const arch = profile?.architecture.primary ?? 'unknown';
    const hasWebUi =
      arch === 'static_website' ||
      arch === 'frontend_spa' ||
      arch === 'fullstack_monolith' ||
      analysis.detectedCommands.some((c) => c.stageType === 'start_frontend' || c.stageType === 'start_static');
    const hasBackend =
      arch === 'backend_api' ||
      arch === 'graphql_api' ||
      arch === 'fullstack_monolith' ||
      arch === 'microservices' ||
      analysis.detectedCommands.some((c) => c.stageType === 'start_backend');
    const missingRuntimes = (profile?.components ?? []).filter((c) => !c.runtimeAvailable);

    const items: ProjectHealthReadinessReport['items'] = [
      {
        component: 'Application architecture & stack',
        status: missingRuntimes.length > 0 ? 'Warning' : analysis.detectedCommands.length > 0 ? 'Ready' : 'Not Configured',
        detail:
          missingRuntimes.length > 0
            ? `Classified as ${arch.replace(/_/g, ' ')}, but runtime missing for: ${missingRuntimes.map((c) => `${c.name} (${c.adapterId})`).join(', ')}.`
            : `${arch.replace(/_/g, ' ')} across ${profile?.components.length ?? 0} component(s) (${analysis.frameworks.join(', ') || 'generic'}).`,
      },
      {
        component: 'Frontend / UI',
        status: hasWebUi ? 'Ready' : 'Warning',
        detail: hasWebUi
          ? 'Web UI detected and eligible for local preview & Playwright browser checks.'
          : `No browser UI component (${arch.replace(/_/g, ' ')}) — browser testing is Not Applicable.`,
      },
      {
        component: 'Backend / Service',
        status: hasBackend ? 'Ready' : 'Warning',
        detail: hasBackend ? 'Backend service entrypoint detected for local execution.' : 'No HTTP backend service detected.',
      },
      {
        component: 'Database isolation',
        status:
          previewReady.databaseIsolation.status === 'isolated_ready' ||
          previewReady.databaseIsolation.status === 'isolation_verified'
            ? 'Connected'
            : previewReady.databaseIsolation.status === 'connection_configured'
            ? 'Warning'
            : previewReady.databaseIsolation.status === 'no_database'
            ? 'Ready'
            : 'Not Configured',
        detail: previewReady.databaseIsolation.message,
      },
      {
        component: 'Browser automation (Playwright)',
        status: !hasWebUi ? 'Ready' : browserAvailable ? 'Ready' : 'Not Installed',
        detail: !hasWebUi
          ? 'Not required for non-UI architectures (API/CLI/Worker).'
          : browserAvailable
          ? `Real headless browser ready (${this.browserAgent.detectedBrowser.name}) for visual & DOM checks.`
          : 'No Chromium/Edge/Chrome executable detected; browser verification will report Unavailable.',
      },
      {
        component: 'OS-level container sandbox (Docker)',
        status: dockerCaps.dockerRunning ? 'Ready' : 'Unavailable',
        detail: dockerCaps.note,
      },
    ];

    const beginnerRecommendations: string[] = [];
    if (!analysis.detectedCommands.some((c) => c.stageType === 'test') && arch !== 'static_website') {
      beginnerRecommendations.push('Add an automated test command (e.g., npm test, pytest, go test, cargo test) so VibeCI can verify logic before deployment.');
    }
    for (const mr of missingRuntimes) {
      if (mr.notes[0]) beginnerRecommendations.push(mr.notes[0]);
    }
    if (previewReady.databaseIsolation.status === 'not_configured') {
      beginnerRecommendations.push('Configure a dedicated local test database URL for every external database (or install Docker) before running write-enabled Safe Preview.');
    }
    if (!dockerCaps.dockerRunning) {
      beginnerRecommendations.push('Docker is optional: your project runs locally in Trusted Local Mode right now.');
    }

    const blockedCount = items.filter((i) => i.status === 'Not Configured').length;
    const overallStatus: ProjectHealthReadinessReport['overallStatus'] =
      blockedCount > 0 || missingRuntimes.length > 0
        ? 'needs_attention'
        : !dockerCaps.dockerRunning || (hasWebUi && !browserAvailable)
        ? 'partial'
        : 'ready';

    const plainParts: string[] = [];
    if (missingRuntimes.length > 0) {
      plainParts.push(`Missing local runtime for ${missingRuntimes.map((m) => m.adapterId).join(', ')}.`);
    } else if (hasWebUi || hasBackend) {
      plainParts.push(`Your ${arch.replace(/_/g, ' ')} project can build and run locally on this computer.`);
    } else {
      plainParts.push(`Detected ${arch.replace(/_/g, ' ')} project.`);
    }
    if (hasWebUi) {
      plainParts.push(
        browserAvailable
          ? `Real Playwright browser testing is ready (${this.browserAgent.detectedBrowser.name}).`
          : 'Browser automation is not installed on this computer.'
      );
    }
    if (previewReady.databaseIsolation.status === 'not_configured') {
      plainParts.push('Write-enabled Safe Preview is blocked until every external database has verified local isolation.');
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
   * Honest end-to-end Application Quality Check:
   * 1. ApplicationProfile & Readiness
   * 2. Dynamic DAG Pipeline (Build, Lint, Typecheck, Unit Tests, Local Security Scan)
   * 3. Safe Preview (only when applicable & isolation passes)
   * 4. Generic Application Testing (API/OpenAPI/GraphQL, Isolated DB tx, Worker, Static/Frontend)
   * 5. Playwright Browser Testing (only when Web UI exists; never false-green when unavailable/blocked!)
   * 6. Optional Domain Pack / Custom Approved Workflow Tests
   */
  public async runTestMyApplication(params: {
    projectId: string;
    approveInstall?: boolean;
    networkMode?: NetworkMode;
    domainPack?: DomainPackId | null;
    simulateBrowserUnavailable?: boolean;
    toolchainOverrides?: Record<string, boolean>;
  }): Promise<QualityAgentRun> {
    const runId = `QA-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const untestedWorkflows: string[] = [];

    // 1. Analyse & Health Readiness
    const healthReadiness = await this.getProjectHealthReadiness(params.projectId);

    // 2. Dynamic DAG Pipeline
    const pipelineRun = await this.pipelines.runPipeline({
      projectId: params.projectId,
      trigger: 'manual',
      approveInstall: Boolean(params.approveInstall),
      networkMode: params.networkMode,
      toolchainOverrides: params.toolchainOverrides,
    });
    const project = (await this.projects.getProject(params.projectId))!;
    const analysis = project.analysis!;
    const profile = analysis.profile;
    const arch = profile?.architecture.primary ?? 'unknown';
    const securityReport = this.pipelines.getLastSecurityReport(params.projectId);

    const hasWebUi =
      arch === 'static_website' ||
      arch === 'frontend_spa' ||
      arch === 'fullstack_monolith' ||
      analysis.detectedCommands.some((c) => c.stageType === 'start_frontend' || c.stageType === 'start_static') ||
      (arch === 'backend_api' && analysis.detectedCommands.some((c) => c.stageType === 'start_backend') && analysis.frameworks.some((f) => ['React', 'Vite', 'Next.js', 'Vue', 'Angular', 'Svelte', 'Static HTML', 'Django'].includes(f)));

    const previewApplicable =
      hasWebUi ||
      arch === 'backend_api' ||
      arch === 'graphql_api' ||
      arch === 'microservices' ||
      arch === 'background_worker' ||
      arch === 'scheduled_job' ||
      analysis.detectedCommands.some(
        (c) =>
          c.stageType === 'start_backend' ||
          c.stageType === 'start_frontend' ||
          c.stageType === 'start_static' ||
          c.stageType === 'start_worker'
      );

    // Derive Build, Unit Tests, and Security breakdown strictly from actual stage results
    const mapStagesToDim = (stageTypes: string[]): VerificationDimensionStatus => {
      const matched = pipelineRun.stages.filter((s) => stageTypes.includes(s.stageType));
      if (matched.length === 0) return 'not_configured';
      if (matched.some((s) => s.status === 'failed')) return 'failed';
      if (matched.some((s) => s.status === 'blocked')) return 'blocked';
      if (matched.some((s) => s.status === 'unavailable')) return 'unavailable';
      if (matched.some((s) => s.status === 'not_configured')) return 'not_configured';
      if (matched.every((s) => s.status === 'not_applicable')) return 'not_applicable';
      if (matched.some((s) => s.status === 'passed')) return 'passed';
      return 'not_run';
    };

    const buildDim = mapStagesToDim(['build']);
    const unitTestDim = mapStagesToDim(['test', 'integration_test']);
    const securityDim: VerificationDimensionStatus = !securityReport
      ? 'not_run'
      : securityReport.overallStatus === 'failed'
      ? 'failed'
      : securityReport.coverageStatus !== 'complete'
      ? 'incomplete'
      : 'passed';

    // 3. Safe Preview Environment (fail-closed if isolation blocked!)
    let previewUrl: string | null = null;
    let backendUrl: string | null = null;
    let previewSessionId: string | null = null;
    let previewRunning = false;
    let previewDim: VerificationDimensionStatus = previewApplicable ? 'not_run' : 'not_applicable';

    if (previewApplicable) {
      const previewReady = await this.previews.getReadiness(params.projectId);
      if (previewReady.readyToLaunch) {
        try {
          const pv = await this.previews.startPreview(params.projectId);
          previewRunning = pv.running;
          previewUrl = pv.previewUrl ?? pv.frontendUrl ?? null;
          backendUrl = pv.backendUrl ?? pv.previewUrl ?? null;
          previewSessionId = pv.sessionId ?? null;
          previewDim = pv.running ? 'passed' : 'failed';
        } catch (err) {
          previewDim = 'failed';
          untestedWorkflows.push(`Safe Preview failed to start: ${(err as Error).message}`);
        }
      } else {
        previewDim = 'blocked';
        untestedWorkflows.push(`Safe Preview blocked (fail-closed): ${previewReady.blockedReason}`);
      }
    }

    // 4. Generic Application Tests (API, Isolated DB, Worker, Static/Frontend)
    const dbSessions = this.previews.getActiveDatabaseSessions(params.projectId);
    const evaluatedDbSessions =
      dbSessions.length > 0
        ? dbSessions
        : this.previews.dbIsolation.evaluateIsolation(project, analysis, this.processManagerSandboxAvailable()).sessions;

    const applicationTestReport = await this.appTester.runGenericTests({
      project,
      analysis,
      previewUrl,
      backendUrl,
      databaseSessions: evaluatedDbSessions,
      previewServices: this.previews.getActiveServicesSummary(params.projectId),
    });

    const dimFromAppChecks = (cats: Array<'api' | 'database' | 'worker' | 'frontend' | 'static' | 'contract'>): VerificationDimensionStatus => {
      const subset = applicationTestReport.checks.filter((c) => cats.includes(c.category));
      if (subset.length === 0 || subset.every((c) => c.status === 'not_applicable')) return 'not_applicable';
      if (subset.some((c) => c.status === 'failed')) return 'failed';
      if (subset.some((c) => c.status === 'blocked')) return 'blocked';
      if (subset.some((c) => c.status === 'unavailable')) return 'unavailable';
      if (subset.some((c) => c.status === 'not_run')) return 'not_run';
      return 'passed';
    };

    const apiDim = dimFromAppChecks(['api', 'contract']);
    const dbDim = dimFromAppChecks(['database']);

    // 5. Playwright Visual Browser Testing (STRICTLY HONEST — NEVER FALSE-GREEN!)
    let browserReport = null;
    let browserDim: VerificationDimensionStatus;

    // Determine whether browser testing applies to this project
    const browserApplicable = hasWebUi || (previewRunning && previewUrl !== null && arch !== 'backend_api' && arch !== 'graphql_api');
    const selectedDomainPack: DomainPackId | null =
      params.domainPack !== undefined
        ? params.domainPack
        : profile?.businessDomain.optionalPackSuggested ?? null;

    if (!browserApplicable) {
      browserDim = 'not_applicable';
    } else if (!previewRunning || !previewUrl) {
      browserDim = previewDim === 'blocked' ? 'blocked' : 'not_run';
      untestedWorkflows.push('Browser visual verification did not run because Safe Preview is not running.');
    } else {
      browserReport = await this.browserAgent.runBrowserTests({
        projectId: params.projectId,
        previewSessionId,
        targetUrl: previewUrl,
        domainPack: selectedDomainPack,
        simulateUnavailable: params.simulateBrowserUnavailable,
      });
      if (browserReport.status === 'passed') browserDim = 'passed';
      else if (browserReport.status === 'unavailable') {
        browserDim = 'unavailable';
        untestedWorkflows.push('Playwright browser verification unavailable (no Chromium/Edge/Chrome binary found).');
      } else {
        browserDim = 'failed';
      }
    }

    // 6. Approved Business / Custom Workflows (optional domain packs + user-defined workflows)
    const savedWorkflows = await this.workflowTester.listWorkflows(params.projectId);
    const workflowResults: WorkflowExecutionResult[] = [];
    let workflowDim: VerificationDimensionStatus = 'not_applicable';

    if (savedWorkflows.length > 0) {
      for (const wf of savedWorkflows) {
        if (!wf.approved && !wf.mandatory) continue;
        const wfRes = await this.workflowTester.runWorkflow({
          projectId: params.projectId,
          workflow: wf,
          targetBaseUrl: previewUrl ?? backendUrl,
          simulateBrowserUnavailable: params.simulateBrowserUnavailable,
        });
        workflowResults.push(wfRes);
        if (wf.mandatory && wfRes.status !== 'passed') {
          untestedWorkflows.push(`Mandatory workflow "${wf.name}" did not pass (${wfRes.status}).`);
        }
      }
      if (workflowResults.length === 0) {
        workflowDim = 'not_applicable';
      } else if (workflowResults.some((w) => w.status === 'failed')) {
        workflowDim = 'failed';
      } else if (workflowResults.some((w) => w.status === 'blocked')) {
        workflowDim = 'blocked';
      } else if (workflowResults.some((w) => w.status === 'unavailable')) {
        workflowDim = 'unavailable';
      } else if (workflowResults.some((w) => w.status === 'incomplete')) {
        workflowDim = 'incomplete';
      } else if (workflowResults.some((w) => w.status === 'not_configured')) {
        workflowDim = 'not_configured';
      } else if (workflowResults.some((w) => w.status === 'not_run')) {
        workflowDim = 'not_run';
      } else {
        workflowDim = 'passed';
      }
    }

    if (!this.dockerAdapter.probeCapabilities().dockerRunning) {
      untestedWorkflows.push('Container-level OS network egress isolation (optional: Docker not installed on this host)');
    }
    for (const g of pipelineRun.gaps ?? []) {
      untestedWorkflows.push(g);
    }

    const breakdown: QualityVerificationBreakdown = {
      build: buildDim,
      unitTests: unitTestDim,
      security: securityDim,
      preview: previewDim,
      browserTests: browserDim,
      apiTests: apiDim,
      databaseTests: dbDim,
      workflows: workflowDim,
    };

    // 7. STRICT HONEST AGGREGATION (ZERO FALSE-GREEN!)
    const openIssues = await this.diagnostics.listIssues(params.projectId, true);
    const dims = Object.values(breakdown);
    const anyFailed = pipelineRun.status === 'failed' || dims.some((d) => d === 'failed');
    const anyGap =
      pipelineRun.status === 'passed_with_gaps' ||
      dims.some((d) => d === 'not_configured' || d === 'unavailable' || d === 'blocked' || d === 'not_run' || d === 'incomplete');

    let overallStatus: QualityAgentRun['status'];
    if (anyFailed) overallStatus = 'failed';
    else if (openIssues.some((i) => i.severity === 'Critical' || i.severity === 'High')) overallStatus = 'issues_found';
    else if (anyGap) overallStatus = 'passed_with_gaps';
    else overallStatus = 'passed';

    let plainLanguageSummary = '';
    let nextRecommendedAction = '';

    if (overallStatus === 'passed') {
      plainLanguageSummary = `All applicable checks executed and passed (build=${buildDim}, tests=${unitTestDim}, security=${securityDim}, preview=${previewDim}, browser=${browserDim}).`;
      nextRecommendedAction = previewUrl
        ? `Open ${previewUrl} to verify your app directly, or go to Deploy Review to approve release.`
        : 'Proceed to Deploy Review when ready to approve local deployment.';
    } else if (overallStatus === 'passed_with_gaps') {
      const gapNames = Object.entries(breakdown)
        .filter(([, v]) => ['not_configured', 'unavailable', 'blocked', 'not_run', 'incomplete'].includes(v))
        .map(([k, v]) => `${k}=${v}`);
      plainLanguageSummary = `Executed checks passed, but full verification has gaps (${gapNames.join(', ')}). VibeCI does not mark unexecuted checks as passed.`;
      nextRecommendedAction = `Address verification gaps (${gapNames[0] ?? 'see readiness'}) or proceed with awareness of untested areas.`;
    } else if (pipelineRun.status === 'failed') {
      plainLanguageSummary = `Build or automated test suite failed with ${openIssues.length} open issue(s) (${pipelineRun.summary}).`;
      nextRecommendedAction = 'Open Issues & Fix Prompts to copy a targeted repair prompt, fix the error, and re-run.';
    } else {
      plainLanguageSummary = `Runtime, API, browser, or workflow verification caught ${openIssues.length} issue(s) (${browserReport?.summary ?? applicationTestReport.summary}).`;
      nextRecommendedAction = 'Inspect screenshots, API/runtime logs, and open issues, apply a fix, and re-run.';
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
      verificationBreakdown: breakdown,
      healthReadiness,
      pipelineRunId: pipelineRun.id,
      pipelineStatus: pipelineRun.status,
      previewUrl,
      previewRunning,
      browserReport,
      applicationTestReport,
      workflowResults,
      securityReport,
      issuesDetectedCount: openIssues.length,
      plainLanguageSummary,
      untestedWorkflows: Array.from(new Set(untestedWorkflows)),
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
      overallStatus === 'passed' || overallStatus === 'passed_with_gaps' ? 'succeeded' : 'failed',
      `Quality Agent ${runId}: ${overallStatus} (build=${buildDim}, tests=${unitTestDim}, sec=${securityDim}, preview=${previewDim}, browser=${browserDim}, api=${apiDim}, db=${dbDim})`
    );

    return result;
  }

  private processManagerSandboxAvailable(): boolean {
    return this.dockerAdapter.probeCapabilities().dockerRunning;
  }
}
