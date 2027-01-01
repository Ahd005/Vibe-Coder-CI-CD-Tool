import React, { useState } from 'react';
import { FileDiff, RefreshCw, Rocket, XCircle } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function DeploymentsPage({
  activeProject,
  review,
  onRefreshReview,
  onDeployed,
  onNotify,
}: {
  activeProject: any;
  review: any;
  onRefreshReview: (version?: string) => Promise<void>;
  onDeployed: () => Promise<void>;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [version, setVersion] = useState('');
  const [diffText, setDiffText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!activeProject) return <div className="card">Select a project to review changes before deploying.</div>;

  const loadDiff = async () => {
    const res = await apiRequest(`/api/projects/${activeProject.id}/deployment/diff`);
    setDiffText(res.diff);
  };

  const approveAndDeploy = async () => {
    if (!window.confirm(`Approve and deploy ${version || review?.version} for "${activeProject.name}" locally?`)) {
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/deployment/execute`, {
        method: 'POST',
        body: JSON.stringify({
          approvedByUser: true,
          version: version.trim() || review?.version,
        }),
      });
      await onDeployed();
      if (res.attempt.status === 'succeeded') {
        onNotify(`Release ${res.release.version} is live on ${res.release.deployUrl || 'snapshot'}.`, 'ok');
      } else {
        onNotify(
          `Attempt ${res.attempt.version} failed health check. Your previous active release (${res.activeRelease?.version ?? 'none'}) stayed running.`,
          'err'
        );
      }
      setVersion('');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Deploy review</h1>
          <p>Review what changed before activating a new local release. New releases are health-checked before traffic switches over.</p>
        </div>
        <div className="row">
          <input
            className="input"
            style={{ width: 140 }}
            placeholder={review?.version || 'v1.0.1'}
            value={version}
            onChange={(e) => setVersion(e.target.value)}
          />
          <button type="button" className="btn" disabled={busy} onClick={() => onRefreshReview(version || undefined)}>
            <RefreshCw size={14} /> Refresh review
          </button>
        </div>
      </div>

      {review && (
        <>
          <div className="grid-2">
            <div className="card">
              <h2>Changed files</h2>
              <div className="row">
                <span className="pill pill-ok">+{review.changes.addedFiles.length} added</span>
                <span className="pill pill-warn">~{review.changes.modifiedFiles.length} modified</span>
                <span className="pill pill-err">-{review.changes.deletedFiles.length} deleted</span>
              </div>
              <div className="muted mono">
                {review.changes.modifiedFiles.slice(0, 8).map((f: string) => <div key={f}>M {f}</div>)}
                {review.changes.addedFiles.slice(0, 8).map((f: string) => <div key={f}>A {f}</div>)}
                {review.changes.deletedFiles.slice(0, 8).map((f: string) => <div key={f}>D {f}</div>)}
              </div>
              {review.changes.migrationChanges.length > 0 && (
                <div className="banner banner-warn">Migration files changed: {review.changes.migrationChanges.join(', ')}</div>
              )}
              <div>
                <button type="button" className="btn btn-sm" onClick={loadDiff}>
                  <FileDiff size={14} /> Show code diff
                </button>
              </div>
              {diffText !== null && <div className="log-box">{diffText}</div>}
            </div>

            <div className="card">
              <h2>Quality &amp; preview checks</h2>
              <div className="list-rows">
                <div className="list-row">
                  <span>Overall readiness</span>
                  {statusPill(review.quality.productionReadiness)}
                </div>
                <div className="list-row">
                  <span>Build</span>
                  {statusPill(review.quality.buildPassed ? 'passed' : 'failed')}
                </div>
                <div className="list-row">
                  <span>Tests</span>
                  {statusPill(review.quality.testsPassed ? 'passed' : 'failed')}
                </div>
                <div className="list-row">
                  <span>Security scan</span>
                  {statusPill(review.quality.securityPassed ? 'passed' : 'failed')}
                </div>
                <div className="list-row">
                  <span>Preview (frontend / backend / DB)</span>
                  <div className="row" style={{ gap: 6 }}>
                    {statusPill(review.previewHealth.frontendStatus)}
                    {statusPill(review.previewHealth.backendStatus)}
                    {statusPill(review.previewHealth.databaseStatus)}
                  </div>
                </div>
              </div>
              {review.quality.warnings.map((w: string, idx: number) => (
                <div key={idx} className="banner banner-warn">{w}</div>
              ))}
            </div>
          </div>

          <div className="card">
            <h2>Release plan &amp; approval</h2>
            <table className="table">
              <tbody>
                <tr><th>Target</th><td>{review.plan.deploymentTarget}</td></tr>
                <tr><th>Version &amp; commit</th><td className="mono">{version || review.plan.version} ({review.plan.commitHash})</td></tr>
                <tr><th>Environment</th><td>{review.plan.envStatus}</td></tr>
                <tr><th>Database migrations</th><td>{review.plan.migrationPlan}</td></tr>
                <tr><th>Rollback protection</th><td>{review.plan.rollbackPlan}</td></tr>
                <tr><th>Expected impact</th><td>{review.plan.estimatedImpact}</td></tr>
              </tbody>
            </table>
            {review.plan.remainingRisks.length > 0 && (
              <div className="banner banner-err">
                <strong>Risks to review:</strong> {review.plan.remainingRisks.join(' ')}
              </div>
            )}

            <div className="row" style={{ marginTop: 6 }}>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={approveAndDeploy}>
                <Rocket size={15} /> {busy ? 'Deploying...' : 'Approve and deploy'}
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => onRefreshReview(version || undefined)}>
                <RefreshCw size={14} /> Check again
              </button>
              <button type="button" className="btn btn-danger" onClick={() => onNotify('Deployment cancelled. Nothing was changed.', 'ok')}>
                <XCircle size={14} /> Cancel
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
