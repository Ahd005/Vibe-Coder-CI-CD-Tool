import React from 'react';
import {
  Activity,
  AlertTriangle,
  Camera,
  CheckCircle2,
  ExternalLink,
  FolderGit2,
  Play,
  Rocket,
  RotateCcw,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { screenshotUrl } from '../api';

export function statusPill(status?: string | null) {
  if (!status) return <span className="pill pill-neutral">None</span>;
  const s = status.toLowerCase();
  if (['passed', 'succeeded', 'up', 'healthy', 'connected', 'isolated_ready', 'ready', 'allowed', 'first_class', 'running'].includes(s)) {
    return <span className="pill pill-ok">{status}</span>;
  }
  if (['failed', 'down', 'unhealthy', 'blocked', 'critical', 'high', 'denied', 'crashed'].includes(s)) {
    return <span className="pill pill-err">{status}</span>;
  }
  if (['deploying', 'staging', 'health_check', 'activating', 'warning', 'degraded', 'medium', 'rolled_back', 'interrupted', 'unconfigured_external', 'detected_only'].includes(s)) {
    return <span className="pill pill-warn">{status}</span>;
  }
  return <span className="pill pill-info">{status}</span>;
}

export function DashboardPage({
  summary,
  activeProject,
  healthReadiness,
  latestQualityRun,
  onNavigate,
  onRunPipeline,
  onTestMyApp,
  busy,
}: {
  summary: any;
  activeProject: any;
  healthReadiness: any;
  latestQualityRun: any;
  onNavigate: (tab: string) => void;
  onRunPipeline: () => void;
  onTestMyApp: () => void;
  busy: boolean;
}) {
  const runtime = summary?.runtimeInfo;
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Developer DevOps Dashboard</h1>
          <p>Local-first AI CI/CD engine on 127.0.0.1 · Worker-isolated SQLite · Playwright Visual Testing.</p>
        </div>
        <div className="row">
          <button className="btn" onClick={() => onNavigate('projects')}>
            <FolderGit2 size={15} /> Connect Project
          </button>
          <button className="btn" disabled={!activeProject || busy} onClick={onRunPipeline}>
            <Play size={15} /> Run Pipeline Only
          </button>
          <button className="btn btn-primary" disabled={!activeProject || busy} onClick={onTestMyApp}>
            <Sparkles size={15} /> {busy ? 'Testing App...' : 'Test My Application'}
          </button>
        </div>
      </div>

      {/* Prominent One-Click AI Application Quality Agent Card */}
      <div className="card" style={{ borderColor: 'rgba(99, 102, 241, 0.5)', background: 'linear-gradient(135deg, #0f1629, #151d3b)' }}>
        <div className="row">
          <div>
            <h2><Sparkles size={17} color="#22d3ee" /> VibeCI AI Application Quality Agent — One-Click Workflow</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              Connect your project and press one button: <strong>Analyse → Build → Test → Safe Preview → Real Playwright Browser Tests &amp; Screenshots → Diagnose</strong>. Deployment always stays a separate explicit approval.
            </p>
          </div>
          <span className="spacer" />
          <button className="btn btn-primary" style={{ padding: '11px 18px', fontWeight: 700 }} disabled={!activeProject || busy} onClick={onTestMyApp}>
            <Sparkles size={16} /> {busy ? 'Running Quality Agent...' : 'TEST MY APPLICATION'}
          </button>
        </div>

        {latestQualityRun && (
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="row">
              {statusPill(latestQualityRun.status)}
              <strong>{latestQualityRun.plainLanguageSummary}</strong>
              <span className="spacer" />
              {latestQualityRun.previewUrl && (
                <a className="btn" href={latestQualityRun.previewUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={14} /> Open Preview
                </a>
              )}
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              <strong>Next recommended action:</strong> {latestQualityRun.nextRecommendedAction}
            </div>
            {latestQualityRun.untestedWorkflows?.length > 0 && (
              <div className="banner banner-warn" style={{ fontSize: 12 }}>
                <strong>Could not test on this host:</strong> {latestQualityRun.untestedWorkflows.join(' · ')}
              </div>
            )}
            {latestQualityRun.browserReport?.screenshots?.length > 0 && activeProject && (
              <div>
                <div className="row muted" style={{ fontSize: 12, marginBottom: 6 }}>
                  <Camera size={14} /> Captured Browser Screenshots ({latestQualityRun.browserReport.browserEngine}):
                </div>
                <div className="grid-4">
                  {latestQualityRun.browserReport.screenshots.map((shot: any) => (
                    <div key={shot.id} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 8, background: '#070b15' }}>
                      <img
                        src={screenshotUrl(activeProject.id, latestQualityRun.browserReport.id, shot.fileName)}
                        alt={`${shot.label} (${shot.viewport})`}
                        style={{ width: '100%', height: 110, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--border)' }}
                      />
                      <div className="row" style={{ marginTop: 6, fontSize: 11 }}>
                        <strong>{shot.label}</strong>
                        <span className="pill pill-neutral">{shot.viewport}</span>
                        {shot.visualChangedFromPrevious === true && <span className="pill pill-warn">Changed</span>}
                        {shot.visualChangedFromPrevious === false && <span className="pill pill-ok">Unchanged</span>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Beginner-Friendly Project Health & Readiness */}
      {healthReadiness && (
        <div className="card">
          <div className="row">
            <h2>Project Health &amp; Readiness — {healthReadiness.projectName}</h2>
            {statusPill(healthReadiness.overallStatus)}
          </div>
          <p style={{ margin: 0 }}>{healthReadiness.plainLanguageSummary}</p>
          <div className="grid-4">
            {healthReadiness.items?.map((item: any) => (
              <div key={item.component} style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong style={{ fontSize: 13 }}>{item.component}</strong>
                  {statusPill(item.status)}
                </div>
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{item.detail}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {runtime && !runtime.sandboxAvailable && (
        <div className="banner banner-warn">
          <strong>Execution Mode Notice (Trusted Local Mode):</strong> No container/VM sandbox (Docker) is installed on this host. Approved project commands execute locally under your OS user account with path-boundary and allowlist checks — do not run untrusted repositories without inspection.
        </div>
      )}

      {runtime?.startupRecoverySummary?.length > 0 && (
        <div className="banner banner-ok">
          <strong>Crash Recovery Reconciled:</strong> {runtime.startupRecoverySummary.join(' · ')}
        </div>
      )}

      <div className="card">
        <h3>Zero-YAML Workflow</h3>
        <div className="stepper">
          <button className={`step-chip ${activeProject ? 'done' : ''}`} onClick={() => onNavigate('projects')}>
            1. Connect &amp; Analyse
          </button>
          <span className="muted">→</span>
          <button className={`step-chip ${summary?.latestRun?.status === 'passed' ? 'done' : ''}`} onClick={() => onNavigate('pipeline')}>
            2. Build &amp; Test
          </button>
          <span className="muted">→</span>
          <button className="step-chip" onClick={() => onNavigate('preview')}>
            3. Live Preview
          </button>
          <span className="muted">→</span>
          <button className="step-chip" onClick={() => onNavigate('issues')}>
            4. AI Diagnose &amp; Fix
          </button>
          <span className="muted">→</span>
          <button className="step-chip" onClick={() => onNavigate('deployments')}>
            5. Review &amp; Approve
          </button>
          <span className="muted">→</span>
          <button className={`step-chip ${summary?.activeRelease ? 'done' : ''}`} onClick={() => onNavigate('history')}>
            6. Deploy &amp; Rollback Memory
          </button>
        </div>
      </div>

      <div className="grid-4">
        <div className="card">
          <span className="muted">Connected Projects</span>
          <div className="metric-value">{summary?.projectCount ?? 0}</div>
          <span className="muted">{activeProject ? `Active: ${activeProject.name}` : 'No project selected'}</span>
        </div>
        <div className="card">
          <span className="muted">Build Success Rate</span>
          <div className="metric-value">{summary?.buildSuccessRate != null ? `${summary.buildSuccessRate}%` : '—'}</div>
          <span className="muted">{summary?.totalRuns ?? 0} real pipeline run(s)</span>
        </div>
        <div className="card">
          <span className="muted">Open Issues</span>
          <div className="metric-value">{summary?.openIssueCount ?? 0}</div>
          <span className="muted">{summary?.criticalIssueCount ?? 0} critical / high</span>
        </div>
        <div className="card">
          <span className="muted">Security &amp; Vault</span>
          <div className="metric-value">{summary?.securityAlertCount ?? 0}</div>
          <span className="muted mono">{runtime?.credentialBackend ?? 'vault'} · DB: {runtime?.dbIntegrity ?? 'ok'}</span>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2><Activity size={16} /> Latest Pipeline Status</h2>
          {summary?.latestRun ? (
            <>
              <div className="row">
                {statusPill(summary.latestRun.status)}
                <span className="mono muted">{summary.latestRun.gitBranch || 'local'} @ {summary.latestRun.gitCommit || 'n/a'}</span>
              </div>
              <p className="muted" style={{ margin: 0 }}>{summary.latestRun.summary}</p>
              <div className="row">
                {summary.latestRun.stages?.map((s: any) => (
                  <span key={s.id} className="pill pill-neutral">{s.name}: {s.status}</span>
                ))}
              </div>
            </>
          ) : (
            <p className="muted">No pipeline executed yet.</p>
          )}
        </div>

        <div className="card">
          <h2><Rocket size={16} /> Deployment State Machine</h2>
          <div className="grid-2">
            <div>
              <div className="muted" style={{ fontSize: 11 }}>ACTIVE RELEASE (RUNNING)</div>
              {summary?.activeRelease ? (
                <>
                  <div style={{ fontWeight: 700, marginTop: 4 }}>{summary.activeRelease.version}</div>
                  <div className="row" style={{ marginTop: 4 }}>{statusPill(summary.activeRelease.healthStatus)}</div>
                  {summary.activeRelease.deployUrl && (
                    <a className="mono" style={{ color: '#67e8f9' }} href={summary.activeRelease.deployUrl} target="_blank" rel="noreferrer">
                      {summary.activeRelease.deployUrl}
                    </a>
                  )}
                </>
              ) : (
                <div className="muted" style={{ marginTop: 4 }}>None</div>
              )}
            </div>
            <div>
              <div className="muted" style={{ fontSize: 11 }}>LATEST ATTEMPT</div>
              {summary?.currentAttempt ? (
                <>
                  <div style={{ fontWeight: 700, marginTop: 4 }}>{summary.currentAttempt.version}</div>
                  <div className="row" style={{ marginTop: 4 }}>{statusPill(summary.currentAttempt.status)}</div>
                </>
              ) : (
                <div className="muted" style={{ marginTop: 4 }}>None</div>
              )}
              <div className="muted" style={{ fontSize: 11, marginTop: 8 }}>
                PREVIOUS KNOWN-GOOD: <strong>{summary?.previousSuccessfulRelease?.version ?? 'None'}</strong>
              </div>
              <button className="btn" style={{ marginTop: 6 }} onClick={() => onNavigate('history')}>
                <RotateCcw size={13} /> History &amp; Rollback
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2><AlertTriangle size={16} /> Recent Diagnostic Issues</h2>
          {summary?.recentIssues?.length ? (
            summary.recentIssues.map((iss: any) => (
              <div key={iss.id} className="row" style={{ borderBottom: '1px solid var(--border)', paddingBottom: 8 }}>
                {statusPill(iss.severity)}
                <span style={{ fontWeight: 600 }}>{iss.category}</span>
                <span className="muted" style={{ flex: 1 }}>{iss.description.slice(0, 110)}</span>
              </div>
            ))
          ) : (
            <div className="row muted"><CheckCircle2 size={15} color="#22c55e" /> Zero open diagnostic issues.</div>
          )}
        </div>

        <div className="card">
          <h2><ShieldAlert size={16} /> Security Architecture</h2>
          <ul className="muted" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
            <li>Loopback-only (<code className="mono">127.0.0.1</code>) with Host header DNS-rebinding defense + Token + CSRF header.</li>
            <li>SQLite isolated in a dedicated Worker Thread (<code className="mono">node:sqlite</code> never blocks HTTP/SSE).</li>
            <li>API keys stored outside SQLite via <code className="mono">{runtime?.credentialBackend ?? 'OS vault'}</code> (refs only in DB).</li>
            <li>Candidate health check runs BEFORE replacing the active release — failed deploys never kill live apps.</li>
          </ul>
        </div>
      </div>
    </>
  );
}
