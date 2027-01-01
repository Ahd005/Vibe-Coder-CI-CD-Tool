import type {
  Project,
  PipelineRun,
  DiagnosticIssue,
  ProjectDeploymentMemory,
  PreviewHealth,
} from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';

export interface FullReportData {
  generatedAt: string;
  project: Project;
  latestRun: PipelineRun | null;
  previewHealth: PreviewHealth;
  issues: DiagnosticIssue[];
  deploymentMemory: ProjectDeploymentMemory;
  aiRecommendations: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class ReportGenerator {
  constructor(private readonly security: SecurityEngine) {}

  public generateJson(data: FullReportData): string {
    const m = data.deploymentMemory;
    const sanitized = {
      generatedAt: data.generatedAt,
      project: {
        id: data.project.id,
        name: data.project.name,
        executionMode: data.project.executionMode,
        sourceType: data.project.sourceType,
        gitBranch: data.project.gitBranch,
        gitCommit: data.project.gitCommit,
        frameworks: data.project.analysis?.frameworks ?? [],
        primaryStackSupported: data.project.analysis?.primaryStackSupported ?? false,
        databases: data.project.analysis?.databases ?? [],
        architectureSummary: data.project.analysis?.architectureSummary ?? '',
      },
      latestPipeline: data.latestRun
        ? {
            id: data.latestRun.id,
            status: data.latestRun.status,
            durationMs: data.latestRun.durationMs,
            summary: data.latestRun.summary,
            stages: data.latestRun.stages.map((s) => ({
              name: s.name,
              status: s.status,
              durationMs: s.durationMs,
              summary: s.outputSummary,
            })),
          }
        : null,
      previewHealth: {
        running: data.previewHealth.running,
        frontendStatus: data.previewHealth.frontendStatus,
        backendStatus: data.previewHealth.backendStatus,
        apiStatus: data.previewHealth.apiStatus,
        databaseStatus: data.previewHealth.databaseStatus,
        databaseNote: data.previewHealth.databaseNote,
      },
      issues: data.issues,
      deploymentMemory: {
        currentAttempt: m.currentAttempt
          ? { id: m.currentAttempt.id, version: m.currentAttempt.version, status: m.currentAttempt.status }
          : null,
        activeRelease: m.activeRelease
          ? { id: m.activeRelease.id, version: m.activeRelease.version, healthStatus: m.activeRelease.healthStatus, checksum: m.activeRelease.artifactChecksum }
          : null,
        lastSuccessfulRelease: m.lastSuccessfulRelease
          ? { id: m.lastSuccessfulRelease.id, version: m.lastSuccessfulRelease.version }
          : null,
        previousSuccessfulRelease: m.previousSuccessfulRelease
          ? { id: m.previousSuccessfulRelease.id, version: m.previousSuccessfulRelease.version }
          : null,
        rollbackAvailable: m.rollbackAvailable,
      },
      aiRecommendations: data.aiRecommendations,
    };

    return this.security.maskSecrets(JSON.stringify(sanitized, null, 2));
  }

  public generateMarkdown(data: FullReportData): string {
    const a = data.project.analysis;
    const m = data.deploymentMemory;
    const lines = [
      `# VibeCI Diagnostic & Deployment Report — ${data.project.name}`,
      `_Generated: ${data.generatedAt} (credentials & secrets automatically redacted)_`,
      '',
      `## 1. Project Overview & Stack`,
      `- **Execution Mode:** ${data.project.executionMode}`,
      `- **Git:** \`${data.project.gitBranch ?? 'local'}\` @ \`${data.project.gitCommit ?? 'n/a'}\``,
      `- **Frameworks:** ${a?.frameworks.join(', ') || 'None detected'} (first-class supported: ${a?.primaryStackSupported ? 'Yes' : 'No'})`,
      `- **Databases:** ${a?.databases.join(', ') || 'None'}`,
      `- **Summary:** ${a?.architectureSummary ?? 'Not analysed yet.'}`,
      '',
      `## 2. Build & Test Pipeline`,
      data.latestRun ? `- **Status:** ${data.latestRun.status.toUpperCase()} (${data.latestRun.summary})` : '- No pipeline runs recorded.',
      ...(data.latestRun?.stages.map((s) => `  - **${s.name}**: \`${s.status}\` — ${s.outputSummary}`) ?? []),
      '',
      `## 3. Live Preview & Runtime Health`,
      `- Frontend: ${data.previewHealth.frontendStatus} | Backend: ${data.previewHealth.backendStatus} | API: ${data.previewHealth.apiStatus} | DB: ${data.previewHealth.databaseStatus}`,
      `- DB Note: ${data.previewHealth.databaseNote}`,
      '',
      `## 4. Diagnostic Issues & Security Findings (${data.issues.length})`,
      ...(data.issues.length === 0
        ? ['- No issues recorded.']
        : data.issues.map(
            (i) =>
              `- **[${i.severity}] ${i.id} (${i.category})** — ${i.description}\n  - _Observed Fact:_ ${i.observedFact}\n  - _Root Cause:_ ${i.rootCause}\n  - _Fix:_ ${i.recommendedSolution}`
          )),
      '',
      `## 5. Deployment Memory`,
      `- **Current Attempt:** ${m.currentAttempt ? `${m.currentAttempt.version} (${m.currentAttempt.status})` : 'None'}`,
      `- **Active Release:** ${m.activeRelease ? `${m.activeRelease.version} (${m.activeRelease.healthStatus})` : 'None'}`,
      `- **Last Successful Release:** ${m.lastSuccessfulRelease ? m.lastSuccessfulRelease.version : 'None'}`,
      `- **Previous Successful (Rollback):** ${m.previousSuccessfulRelease ? m.previousSuccessfulRelease.version : 'None'}`,
      '',
      `## 6. AI Repair Recommendations`,
      data.aiRecommendations || 'No open recommendations.',
      '',
    ];
    return this.security.maskSecrets(lines.join('\n'));
  }

  public generateHtml(data: FullReportData): string {
    const mdMasked = this.generateMarkdown(data);
    const m = data.deploymentMemory;
    const issuesHtml =
      data.issues.length === 0
        ? '<p class="ok">No open issues or security alerts.</p>'
        : data.issues
            .map(
              (i) => `
          <div class="card">
            <span class="badge ${escapeHtml(i.severity.toLowerCase())}">${escapeHtml(i.severity)}</span>
            <strong>${escapeHtml(i.id)} — ${escapeHtml(i.category)}</strong>
            <p>${escapeHtml(this.security.maskSecrets(i.description))}</p>
            <p class="muted"><strong>Observed fact:</strong> ${escapeHtml(this.security.maskSecrets(i.observedFact))}</p>
            <p class="muted"><strong>Fix:</strong> ${escapeHtml(this.security.maskSecrets(i.recommendedSolution))}</p>
          </div>`
            )
            .join('\n');

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>VibeCI Report — ${escapeHtml(data.project.name)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0b1020; color: #e5e7eb; max-width: 960px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.5; }
  .card { background: #131a2e; border: 1px solid #26314f; border-radius: 10px; padding: 1rem; margin: 0.75rem 0; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-right: 6px; }
  .critical, .high { background: #7f1d1d; color: #fecaca; }
  .medium { background: #78350f; color: #fde68a; }
  .low, .informational { background: #1e3a8a; color: #bfdbfe; }
  .ok { color: #86efac; }
  .muted { color: #94a3b8; font-size: 0.9rem; }
  pre { background: #060914; padding: 1rem; border-radius: 8px; overflow-x: auto; font-size: 0.85rem; }
</style>
</head>
<body>
  <h1>VibeCI Report — ${escapeHtml(data.project.name)}</h1>
  <p class="muted">Generated ${escapeHtml(data.generatedAt)} · Sensitive credentials automatically redacted</p>
  <div class="card">
    <h2>Deployment Memory</h2>
    <p>Current Attempt: <strong>${escapeHtml(m.currentAttempt?.version ?? 'None')}</strong> (${escapeHtml(m.currentAttempt?.status ?? 'n/a')})</p>
    <p>Active Release: <strong>${escapeHtml(m.activeRelease?.version ?? 'None')}</strong> (${escapeHtml(m.activeRelease?.healthStatus ?? 'n/a')})</p>
    <p>Last Successful: <strong>${escapeHtml(m.lastSuccessfulRelease?.version ?? 'None')}</strong> · Previous Successful (Rollback): <strong>${escapeHtml(m.previousSuccessfulRelease?.version ?? 'None')}</strong></p>
  </div>
  <h2>Diagnostic Issues</h2>
  ${issuesHtml}
  <div class="card"><h2>Full Markdown Summary</h2><pre>${escapeHtml(mdMasked)}</pre></div>
</body>
</html>`;
    return this.security.maskSecrets(html);
  }
}
