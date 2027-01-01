import React from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  FolderGit2,
  Play,
  Rocket,
  RotateCcw,
  ShieldAlert,
} from 'lucide-react';

export function statusPill(status?: string | null) {
  if (!status) return <span className="pill pill-neutral">None</span>;
  const s = status.toLowerCase();
  if (['passed', 'succeeded', 'up', 'healthy', 'connected', 'isolated_ready', 'ready', 'allowed'].includes(s)) {
    return <span className="pill pill-ok">{status}</span>;
  }
  if (['failed', 'down', 'unhealthy', 'blocked', 'critical', 'high', 'denied'].includes(s)) {
    return <span className="pill pill-err">{status}</span>;
  }
  if (['running', 'deploying', 'warning', 'degraded', 'medium', 'rolled_back', 'interrupted'].includes(s)) {
    return <span className="pill pill-warn">{status}</span>;
  }
  return <span className="pill pill-info">{status}</span>;
}

export function DashboardPage({
  summary,
  activeProject,
  onNavigate,
  onRunPipeline,
  busy,
}: {
  summary: any;
  activeProject: any;
  onNavigate: (tab: string) => void;
  onRunPipeline: () => void;
  busy: boolean;
}) {
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Developer DevOps Dashboard</h1>
          <p>Local-first AI CI/CD engine running on 127.0.0.1 — all metrics come from real local execution &amp; SQLite state.</p>
        </div>
        <div className="row">
          <button className="btn" onClick={() => onNavigate('projects')}>
            <FolderGit2 size={15} /> Connect Project
          </button>
          <button className="btn btn-primary" disabled={!activeProject || busy} onClick={onRunPipeline}>
            <Play size={15} /> {busy ? 'Running...' : 'Run Pipeline'}
          </button>
        </div>
      </div>

      <div className="card">
        <h3>Zero-YAML Workflow</h3>
        <div className="stepper">
          <button className={`step-chip ${activeProject ? 'done' : ''}`} onClick={() => onNavigate('projects')}>
            1. Connect &amp; Analyse
          </button>
          <span className="muted">→</span>
          <button
            className={`step-chip ${summary?.latestRun?.status === 'passed' ? 'done' : ''}`}
            onClick={() => onNavigate('pipeline')}
          >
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
          <button
            className={`step-chip ${summary?.currentDeployment?.status === 'succeeded' ? 'done' : ''}`}
            onClick={() => onNavigate('history')}
          >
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
          <div className="metric-value">
            {summary?.buildSuccessRate != null ? `${summary.buildSuccessRate}%` : '—'}
          </div>
          <span className="muted">{summary?.totalRuns ?? 0} total pipeline run(s)</span>
        </div>
        <div className="card">
          <span className="muted">Open Issues</span>
          <div className="metric-value">{summary?.openIssueCount ?? 0}</div>
          <span className="muted">{summary?.criticalIssueCount ?? 0} critical / high</span>
        </div>
        <div className="card">
          <span className="muted">Security Alerts</span>
          <div className="metric-value">{summary?.securityAlertCount ?? 0}</div>
          <span className="muted">Secrets &amp; dependency checks</span>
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
                  <span key={s.id} className="pill pill-neutral">
                    {s.name}: {s.status}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <p className="muted">No pipeline has been executed yet. Connect a project and run your first pipeline.</p>
          )}
        </div>

        <div className="card">
          <h2><Rocket size={16} /> Deployment Memory</h2>
          <div className="grid-2">
            <div>
              <div className="muted" style={{ fontSize: 12 }}>CURRENT DEPLOYMENT</div>
              {summary?.currentDeployment ? (
                <>
                  <div style={{ fontWeight: 700, marginTop: 4 }}>{summary.currentDeployment.version}</div>
                  <div className="row" style={{ marginTop: 4 }}>
                    {statusPill(summary.currentDeployment.status)}
                    {statusPill(summary.currentDeployment.healthStatus)}
                  </div>
                  {summary.currentDeployment.deployUrl && (
                    <a className="mono" style={{ color: '#67e8f9' }} href={summary.currentDeployment.deployUrl} target="_blank" rel="noreferrer">
                      {summary.currentDeployment.deployUrl}
                    </a>
                  )}
                </>
              ) : (
                <div className="muted" style={{ marginTop: 4 }}>No deployment yet</div>
              )}
            </div>
            <div>
              <div className="muted" style={{ fontSize: 12 }}>LAST SUCCESSFUL</div>
              {summary?.lastSuccessfulDeployment ? (
                <>
                  <div style={{ fontWeight: 700, marginTop: 4 }}>{summary.lastSuccessfulDeployment.version}</div>
                  <div className="muted mono" style={{ marginTop: 4 }}>
                    {summary.lastSuccessfulDeployment.gitCommit || 'local'}
                  </div>
                  <button className="btn" style={{ marginTop: 8 }} onClick={() => onNavigate('history')}>
                    <RotateCcw size={13} /> Rollback Options
                  </button>
                </>
              ) : (
                <div className="muted" style={{ marginTop: 4 }}>None recorded</div>
              )}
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
          <h2><ShieldAlert size={16} /> Security &amp; Local Privacy</h2>
          <ul className="muted" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
            <li>Local-only binding on <code className="mono">127.0.0.1</code> with per-installation auth token.</li>
            <li>Project filesystem sandbox enforces canonical path boundaries &amp; blocks symlink escapes.</li>
            <li>Secret masking redacts API keys, tokens, and passwords in logs, API responses, and exported reports.</li>
            <li>Explicit approval gates protect dependency installs, code patches, deployments, and rollbacks.</li>
          </ul>
        </div>
      </div>
    </>
  );
}
