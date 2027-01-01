import type { Project, PipelineRun, DiagnosticIssue, DeploymentRecord, PreviewHealth } from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';

export interface FullReportData {
  generatedAt: string;
  project: Project;
  latestRun: PipelineRun | null;
  previewHealth: PreviewHealth;
  issues: DiagnosticIssue[];
  currentDeployment: DeploymentRecord | null;
  lastSuccessfulDeployment: DeploymentRecord | null;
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
    // Strip complete logs if huge and mask every single string
    const sanitized = {
      generatedAt: data.generatedAt,
      project: {
        id: data.project.id,
        name: data.project.name,
        sourceType: data.project.sourceType,
        gitBranch: data.project.gitBranch,
        gitCommit: data.project.gitCommit,
        frameworks: data.project.analysis?.frameworks ?? [],
        languages: data.project.analysis?.languages ?? [],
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
        checkedEndpoints: data.previewHealth.checkedEndpoints,
      },
      issues: data.issues,
      deployments: {
        current: data.currentDeployment
          ? {
              id: data.currentDeployment.id,
              version: data.currentDeployment.version,
              status: data.currentDeployment.status,
              deployedAt: data.currentDeployment.deployedAt,
              commit: data.currentDeployment.gitCommit,
              checksum: data.currentDeployment.artifactChecksum,
              configFingerprint: data.currentDeployment.configFingerprint,
            }
          : null,
        lastSuccessful: data.lastSuccessfulDeployment
          ? {
              id: data.lastSuccessfulDeployment.id,
              version: data.lastSuccessfulDeployment.version,
              deployedAt: data.lastSuccessfulDeployment.deployedAt,
              commit: data.lastSuccessfulDeployment.gitCommit,
              rollbackAvailable: data.lastSuccessfulDeployment.rollbackAvailable,
            }
          : null,
      },
      aiRecommendations: data.aiRecommendations,
    };

    return this.security.maskSecrets(JSON.stringify(sanitized, null, 2));
  }

  public generateMarkdown(data: FullReportData): string {
    const a = data.project.analysis;
    const lines = [
      `# VibeCI Diagnostic & Deployment Report — ${data.project.name}`,
      `_Generated: ${data.generatedAt} (credentials & secrets automatically redacted)_`,
      '',
      `## 1. Project Overview & Detected Stack`,
      `- **Source:** ${data.project.sourceType} (\`${data.project.gitBranch ?? 'local'}\` @ \`${data.project.gitCommit ?? 'n/a'}\`)`,
      `- **Frameworks:** ${a?.frameworks.join(', ') || 'None detected'}`,
      `- **Languages:** ${a?.languages.join(', ') || 'Unknown'}`,
      `- **Databases:** ${a?.databases.join(', ') || 'None'}`,
      `- **Summary:** ${a?.architectureSummary ?? 'Not analysed yet.'}`,
      '',
      `## 2. Build & Test Pipeline`,
      data.latestRun
        ? `- **Status:** ${data.latestRun.status.toUpperCase()} (${data.latestRun.summary})`
        : '- No pipeline runs recorded yet.',
      ...(data.latestRun?.stages.map(
        (s) => `  - **${s.name}**: \`${s.status}\` — ${s.outputSummary}`
      ) ?? []),
      '',
      `## 3. Live Preview & Runtime Health`,
      `- Running: ${data.previewHealth.running ? 'Yes' : 'No'}`,
      `- Frontend: ${data.previewHealth.frontendStatus} | Backend: ${data.previewHealth.backendStatus} | API: ${data.previewHealth.apiStatus} | Database: ${data.previewHealth.databaseStatus}`,
      '',
      `## 4. Diagnostic Issues & Security Findings (${data.issues.length})`,
      ...(data.issues.length === 0
        ? ['- No issues recorded.']
        : data.issues.map(
            (i) =>
              `- **[${i.severity}] ${i.id} (${i.category})** — ${i.description}\n  - _Root cause:_ ${i.rootCause}\n  - _Recommended fix:_ ${i.recommendedSolution}`
          )),
      '',
      `## 5. Deployment Status`,
      `- **Current Deployment:** ${data.currentDeployment ? `${data.currentDeployment.version} (${data.currentDeployment.status})` : 'None'}`,
      `- **Last Successful Deployment:** ${data.lastSuccessfulDeployment ? `${data.lastSuccessfulDeployment.version} (${data.lastSuccessfulDeployment.deployedAt})` : 'None'}`,
      '',
      `## 6. AI Recommendations`,
      data.aiRecommendations || 'No open recommendations.',
      '',
    ];
    return this.security.maskSecrets(lines.join('\n'));
  }

  public generateHtml(data: FullReportData): string {
    const mdMasked = this.generateMarkdown(data);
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
            <p class="muted"><strong>Root cause:</strong> ${escapeHtml(this.security.maskSecrets(i.rootCause))}</p>
            <p class="muted"><strong>Fix:</strong> ${escapeHtml(this.security.maskSecrets(i.recommendedSolution))}</p>
          </div>`
            )
            .join('\n');

    const stagesHtml = (data.latestRun?.stages ?? [])
      .map(
        (s) =>
          `<tr><td>${escapeHtml(s.name)}</td><td>${escapeHtml(s.status)}</td><td>${s.durationMs ?? 0} ms</td><td>${escapeHtml(
            this.security.maskSecrets(s.outputSummary)
          )}</td></tr>`
      )
      .join('\n');

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>VibeCI Report — ${escapeHtml(data.project.name)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0b1020; color: #e5e7eb; max-width: 960px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.5; }
  h1, h2 { color: #f8fafc; }
  .card { background: #131a2e; border: 1px solid #26314f; border-radius: 10px; padding: 1rem; margin: 0.75rem 0; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-right: 6px; }
  .critical, .high { background: #7f1d1d; color: #fecaca; }
  .medium { background: #78350f; color: #fde68a; }
  .low, .informational { background: #1e3a8a; color: #bfdbfe; }
  .ok { color: #86efac; }
  .muted { color: #94a3b8; font-size: 0.9rem; }
  table { width: 100%; border-collapse: collapse; margin-top: 0.5rem; }
  th, td { text-align: left; border-bottom: 1px solid #26314f; padding: 8px; }
  pre { background: #060914; padding: 1rem; border-radius: 8px; overflow-x: auto; font-size: 0.85rem; }
</style>
</head>
<body>
  <h1>VibeCI Report — ${escapeHtml(data.project.name)}</h1>
  <p class="muted">Generated ${escapeHtml(data.generatedAt)} · Sensitive credentials automatically redacted</p>
  <div class="card">
    <h2>Detected Stack</h2>
    <p>${escapeHtml(data.project.analysis?.architectureSummary ?? 'Not analysed')}</p>
  </div>
  <div class="card">
    <h2>Latest Pipeline (${escapeHtml(data.latestRun?.status ?? 'none')})</h2>
    <table><thead><tr><th>Stage</th><th>Status</th><th>Duration</th><th>Summary</th></tr></thead><tbody>${stagesHtml}</tbody></table>
  </div>
  <div class="card">
    <h2>Live Preview Health</h2>
    <p>Frontend: <strong>${escapeHtml(data.previewHealth.frontendStatus)}</strong> · Backend: <strong>${escapeHtml(
      data.previewHealth.backendStatus
    )}</strong> · API: <strong>${escapeHtml(data.previewHealth.apiStatus)}</strong> · Database: <strong>${escapeHtml(
      data.previewHealth.databaseStatus
    )}</strong></p>
  </div>
  <h2>Diagnostic Issues & Security Findings</h2>
  ${issuesHtml}
  <div class="card">
    <h2>Deployment Memory</h2>
    <p>Current: <strong>${escapeHtml(data.currentDeployment?.version ?? 'None')}</strong> (${escapeHtml(
      data.currentDeployment?.status ?? 'n/a'
    )})</p>
    <p>Last Successful: <strong>${escapeHtml(data.lastSuccessfulDeployment?.version ?? 'None')}</strong></p>
  </div>
  <div class="card">
    <h2>Markdown Summary</h2>
    <pre>${escapeHtml(mdMasked)}</pre>
  </div>
</body>
</html>`;
    return this.security.maskSecrets(html);
  }
}
