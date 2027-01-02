import React from 'react';
import {
  Camera,
  CheckCircle2,
  Copy,
  ExternalLink,
  FolderGit2,
  Play,
  RotateCcw,
} from 'lucide-react';
import { screenshotUrl } from '../api';

function formatStatusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

export function statusPill(status?: string | null) {
  if (!status) {
    return (
      <span className="pill pill-neutral">
        <span className="status-dot status-dot-neutral" aria-hidden="true" />
        None
      </span>
    );
  }
  const s = status.toLowerCase();
  const label = formatStatusLabel(status);
  if (['pass', 'passed', 'succeeded', 'up', 'healthy', 'connected', 'isolated_ready', 'isolation_verified', 'provisioned', 'read_write_tested', 'ready', 'allowed', 'first_class', 'running', 'complete'].includes(s)) {
    return (
      <span className="pill pill-ok">
        <span className="status-dot status-dot-ok" aria-hidden="true" />
        {label}
      </span>
    );
  }
  if (['fail', 'failed', 'down', 'unhealthy', 'blocked', 'critical', 'high', 'denied', 'crashed'].includes(s)) {
    return (
      <span className="pill pill-err">
        <span className="status-dot status-dot-err" aria-hidden="true" />
        {label}
      </span>
    );
  }
  if (
    [
      'deploying',
      'staging',
      'health_check',
      'activating',
      'warning',
      'degraded',
      'medium',
      'rolled_back',
      'interrupted',
      'connection_configured',
      'detected',
      'unconfigured_external',
      'detected_only',
      'partially_supported',
      'passed_with_gaps',
      'issues_found',
      'incomplete',
      'needs_attention',
      'not_configured',
      'not configured',
      'unavailable',
      'not installed',
      'partial',
    ].includes(s)
  ) {
    return (
      <span className="pill pill-warn">
        <span className="status-dot status-dot-warn" aria-hidden="true" />
        {label}
      </span>
    );
  }
  if (['not_applicable', 'not_run', 'skipped', 'queued', 'pending', 'unsupported'].includes(s)) {
    return (
      <span className="pill pill-neutral">
        <span className="status-dot status-dot-neutral" aria-hidden="true" />
        {label}
      </span>
    );
  }
  return (
    <span className="pill pill-info">
      <span className="status-dot status-dot-info" aria-hidden="true" />
      {label}
    </span>
  );
}

export function DashboardPage({
  summary,
  activeProject,
  preview,
  issues,
  runs,
  deployMemory,
  healthReadiness,
  latestQualityRun,
  onNavigate,
  onRunPipeline,
  onTestMyApp,
  onNotify,
  busy,
}: {
  summary: any;
  activeProject: any;
  preview: any;
  issues: any[];
  runs: any[];
  deployMemory: any;
  healthReadiness: any;
  latestQualityRun: any;
  onNavigate: (tab: string) => void;
  onRunPipeline: () => void;
  onTestMyApp: () => void;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
  busy: boolean;
}) {
  const runtime = summary?.runtimeInfo;
  const openIssues = (issues ?? []).filter((i) => i.status === 'open');
  const latestRun = runs?.[0] ?? null;
  const livePreviewUrl = preview?.running ? preview.previewUrl || preview.frontendUrl : latestQualityRun?.previewUrl;

  const copyPrompt = async (prompt: string, label: string) => {
    await navigator.clipboard.writeText(prompt);
    onNotify(`Copied fix prompt for ${label}.`, 'ok');
  };

  if (!activeProject) {
    return (
      <>
        <div className="page-header">
          <div>
            <h1>Connect a project</h1>
            <p>Choose a local folder or GitHub repository to analyse, test, and preview it on this computer.</p>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => onNavigate('projects')}>
            <FolderGit2 size={15} /> Connect project
          </button>
        </div>
        <div className="card">
          <p className="muted" style={{ margin: 0 }}>
            No project is connected yet. Connect a project folder to run builds, preview your app with isolated test data, and review deployments.
          </p>
        </div>
      </>
    );
  }

  const passedStages = latestRun?.stages?.filter((s: any) => s.status === 'passed').length ?? 0;
  const failedStages = latestRun?.stages?.filter((s: any) => s.status === 'failed').length ?? 0;
  const totalStages = latestRun?.stages?.length ?? 0;

  return (
    <>
      <div className="page-header">
        <div>
          <h1>{activeProject.name}</h1>
          <p className="mono" style={{ fontSize: 12.5 }}>
            {activeProject.localPath}
            {activeProject.gitBranch ? ` (${activeProject.gitBranch})` : ''}
          </p>
        </div>
        <div className="row">
          {!preview?.running && livePreviewUrl && (
            <a className="btn" href={livePreviewUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} /> Open preview
            </a>
          )}
          <button type="button" className="btn" disabled={busy} onClick={onRunPipeline}>
            <Play size={14} /> Build &amp; tests
          </button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={onTestMyApp}>
            <Play size={14} /> {busy ? 'Running check...' : 'Run full check'}
          </button>
        </div>
      </div>

      {preview?.running && livePreviewUrl && (
        <div className="url-bar">
          <div>
            <div className="row" style={{ gap: 8 }}>
              <span className="status-dot status-dot-ok" aria-hidden="true" />
              <span style={{ fontWeight: 600 }}>Safe preview is running</span>
              <span className="muted" style={{ fontSize: 12.5 }}>Isolated test data, production untouched</span>
            </div>
            <div className="mono url-bar-link" style={{ marginTop: 4 }}>{livePreviewUrl}</div>
          </div>
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => onNavigate('preview')}>
              Inspect preview
            </button>
            <a className="btn btn-primary btn-sm" href={livePreviewUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={13} /> Open site
            </a>
          </div>
        </div>
      )}

      {runtime?.startupRecoverySummary?.length > 0 && (
        <div className="banner banner-ok">
          <strong>Recovered on startup:</strong> {runtime.startupRecoverySummary.join(' ')}
        </div>
      )}

      <div className="workspace-grid">
        {/* Left: primary evidence, browser screenshots, and open findings */}
        <div className="stack">
          <div className="card">
            <div className="row">
              <h2>Latest check</h2>
              {statusPill(latestQualityRun?.status ?? latestRun?.status ?? null)}
              <span className="spacer" />
              {latestRun?.durationMs != null && (
                <span className="mono muted">{(latestRun.durationMs / 1000).toFixed(1)}s</span>
              )}
            </div>

            {latestQualityRun ? (
              <>
                <p style={{ margin: 0 }}>{latestQualityRun.plainLanguageSummary}</p>
                <div className="muted" style={{ fontSize: 13 }}>
                  Next step: {latestQualityRun.nextRecommendedAction}
                </div>
                {latestQualityRun.verificationBreakdown && (
                  <div className="row" style={{ gap: 8, marginTop: 4 }}>
                    {Object.entries(latestQualityRun.verificationBreakdown).map(([dim, val]: [string, any]) => (
                      <div key={dim} className="card-subtle" style={{ padding: '6px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontSize: 12.5, fontWeight: 550 }}>{dim.replace(/([A-Z])/g, ' $1')}</span>
                        {statusPill(String(val))}
                      </div>
                    ))}
                  </div>
                )}
                {latestQualityRun.untestedWorkflows?.length > 0 && (
                  <div className="banner banner-warn">
                    <strong>Not tested on this computer:</strong> {latestQualityRun.untestedWorkflows.join(' ')}
                  </div>
                )}
              </>
            ) : latestRun ? (
              <p style={{ margin: 0 }}>
                {passedStages} of {totalStages} stages passed{failedStages ? `, ${failedStages} failed` : ''}. {latestRun.summary}
              </p>
            ) : (
              <p className="muted" style={{ margin: 0 }}>
                Run a full check to build the project, run its tests, start an isolated preview, and inspect pages in a headless browser. Deployment stays a separate approval step.
              </p>
            )}

            {latestRun?.stages?.length > 0 && (
              <div className="list-rows" style={{ marginTop: 4 }}>
                {latestRun.stages.map((st: any) => (
                  <div key={st.id} className="list-row">
                    <div>
                      <span style={{ fontWeight: 500 }}>{st.name}</span>
                      {st.outputSummary && (
                        <div className="muted" style={{ fontSize: 12.5 }}>{st.outputSummary}</div>
                      )}
                    </div>
                    <div className="row" style={{ gap: 8 }}>
                      {st.durationMs != null && <span className="mono muted">{(st.durationMs / 1000).toFixed(1)}s</span>}
                      {statusPill(st.status)}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {latestQualityRun?.browserReport?.screenshots?.length > 0 && (
              <div style={{ marginTop: 6 }}>
                <div className="row" style={{ marginBottom: 8 }}>
                  <Camera size={14} />
                  <span style={{ fontWeight: 600, fontSize: 13 }}>
                    Captured screens ({latestQualityRun.browserReport.browserEngine})
                  </span>
                </div>
                <div className="screenshot-grid">
                  {latestQualityRun.browserReport.screenshots.map((shot: any) => {
                    const url = screenshotUrl(activeProject.id, latestQualityRun.browserReport.id, shot.fileName);
                    return (
                      <a key={shot.id} className="screenshot-card" href={url} target="_blank" rel="noreferrer">
                        <img src={url} alt={`${shot.label} (${shot.viewport})`} />
                        <div className="row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                          <span style={{ fontWeight: 600 }}>{shot.label}</span>
                          <span className="muted">{shot.viewport}</span>
                        </div>
                        {shot.visualChangedFromPrevious === true && statusPill('changed')}
                      </a>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="card">
            <div className="row">
              <h2>Open issues ({openIssues.length})</h2>
              <span className="spacer" />
              {openIssues.length > 0 && (
                <div className="row" style={{ gap: 8 }}>
                  <button type="button" className="text-link-btn" onClick={() => onNavigate('ai')}>
                    Ask AI to explain
                  </button>
                  <button type="button" className="text-link-btn" onClick={() => onNavigate('issues')}>
                    View all issues
                  </button>
                </div>
              )}
            </div>

            {openIssues.length === 0 ? (
              <div className="row muted">
                <CheckCircle2 size={15} color="#16a34a" />
                <span>No open diagnostic issues for {activeProject.name}.</span>
              </div>
            ) : (
              <div className="list-rows">
                {openIssues.slice(0, 6).map((iss: any) => (
                  <div key={iss.id} className="list-row">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="row" style={{ gap: 8 }}>
                        {statusPill(iss.severity)}
                        <span style={{ fontWeight: 600 }}>{iss.category}</span>
                        {iss.filePath && (
                          <code className="mono muted">
                            {iss.filePath}
                            {iss.line ? `:${iss.line}` : ''}
                          </code>
                        )}
                      </div>
                      <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                        {iss.description.length > 160 ? `${iss.description.slice(0, 160)}...` : iss.description}
                      </div>
                    </div>
                    {iss.repairPrompt && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void copyPrompt(iss.repairPrompt, iss.id)}
                      >
                        <Copy size={13} /> Copy fix prompt
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right: readiness inspector & release state */}
        <div className="stack">
          {healthReadiness && (
            <div className="card">
              <div className="row">
                <h2>Project readiness</h2>
                <span className="spacer" />
                {statusPill(healthReadiness.overallStatus)}
              </div>
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>{healthReadiness.plainLanguageSummary}</p>
              <div className="list-rows">
                {healthReadiness.items?.map((item: any) => (
                  <div key={item.component} className="list-row">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 550, fontSize: 13.5 }}>{item.component}</div>
                      <div className="muted" style={{ fontSize: 12.5, marginTop: 2 }}>{item.detail}</div>
                    </div>
                    {statusPill(item.status)}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="card">
            <div className="row">
              <h2>Releases &amp; rollback</h2>
              <span className="spacer" />
              <button type="button" className="text-link-btn" onClick={() => onNavigate('deployments')}>
                Review deploy
              </button>
            </div>
            <table className="table">
              <tbody>
                <tr>
                  <th>Running release</th>
                  <td>
                    {deployMemory?.activeRelease ? (
                      <div className="row" style={{ gap: 6 }}>
                        <strong>{deployMemory.activeRelease.version}</strong>
                        {statusPill(deployMemory.activeRelease.healthStatus)}
                      </div>
                    ) : (
                      <span className="muted">Not deployed yet</span>
                    )}
                  </td>
                </tr>
                <tr>
                  <th>Latest attempt</th>
                  <td>
                    {deployMemory?.currentAttempt ? (
                      <div className="row" style={{ gap: 6 }}>
                        <span>{deployMemory.currentAttempt.version}</span>
                        {statusPill(deployMemory.currentAttempt.status)}
                      </div>
                    ) : (
                      <span className="muted">None</span>
                    )}
                  </td>
                </tr>
                <tr>
                  <th>Rollback target</th>
                  <td>
                    {deployMemory?.previousSuccessfulRelease ? (
                      <strong>{deployMemory.previousSuccessfulRelease.version}</strong>
                    ) : (
                      <span className="muted">None saved yet</span>
                    )}
                  </td>
                </tr>
              </tbody>
            </table>
            <div className="row">
              <button type="button" className="btn btn-sm" onClick={() => onNavigate('history')}>
                <RotateCcw size={13} /> Open release history
              </button>
            </div>
          </div>

          {runtime && !runtime.sandboxAvailable && (
            <div className="card-subtle" style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
              <strong>Trusted Local Mode:</strong> Docker is not installed on this machine, so approved project commands run under your local user account. Inspect unfamiliar repositories before running scripts.
            </div>
          )}
        </div>
      </div>
    </>
  );
}
