import React, { useState } from 'react';
import { ExternalLink, GitCompare, RotateCcw } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function HistoryRollbackPage({
  activeProject,
  memory,
  onRefresh,
  onNotify,
}: {
  activeProject: any;
  memory: {
    currentAttempt: any;
    activeRelease: any;
    lastSuccessfulRelease: any;
    previousSuccessfulRelease: any;
    rollbackAvailable: boolean;
    releases: any[];
    attempts: any[];
    recoveryNotices?: string[];
  };
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [ackDb, setAckDb] = useState(false);
  const [comparison, setComparison] = useState<any>(null);
  const [busy, setBusy] = useState(false);

  if (!activeProject) return <div className="card">Select a project to inspect deployment memory and rollbacks.</div>;

  const doRollback = async (targetReleaseId?: string) => {
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/rollback`, {
        method: 'POST',
        body: JSON.stringify({
          targetReleaseId,
          approvedByUser: true,
          acknowledgeDatabaseNotRolledBack: ackDb,
        }),
      });
      await onRefresh();
      onNotify(`Rolled back to ${res.restoredRelease.version}. ${res.databaseNotice}`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const comparePrevCurrent = async () => {
    if (!memory.previousSuccessfulRelease || !memory.activeRelease) return;
    const res = await apiRequest(
      `/api/projects/${activeProject.id}/deployments/compare?from=${memory.previousSuccessfulRelease.id}&to=${memory.activeRelease.id}`
    );
    setComparison(res.comparison);
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Deployment Memory &amp; Smart Rollback</h1>
          <p>Separates failed/running attempts from immutable active releases. Failed deployments never overwrite your working app.</p>
        </div>
        {memory.activeRelease && memory.previousSuccessfulRelease && memory.activeRelease.id !== memory.previousSuccessfulRelease.id && (
          <button className="btn" onClick={comparePrevCurrent}>
            <GitCompare size={14} /> Compare Previous vs Active Release
          </button>
        )}
      </div>

      {memory.recoveryNotices?.length ? (
        <div className="banner banner-warn">
          <strong>Startup Recovery Notices:</strong> {memory.recoveryNotices.join(' · ')}
        </div>
      ) : null}

      {(memory as any).activeDiffersFromLastSuccessful && (
        <div className="banner banner-warn">
          <strong>Rollback Active:</strong> Your live <strong>Active Release ({memory.activeRelease?.version})</strong> intentionally differs from the most recently deployed <strong>Last Successful Release ({memory.lastSuccessfulRelease?.version})</strong>. Historical deployment records are preserved intact.
        </div>
      )}

      {(memory as any).gateway && (
        <div className="card">
          <div className="row">
            <strong>Stable Local Gateway</strong>
            {statusPill((memory as any).gateway.listening ? 'running' : 'stopped')}
            <span className="mono">
              {(memory as any).gateway.gatewayUrl || 'Allocated on first deployment'} → upstream port{' '}
              {(memory as any).gateway.activeUpstreamPort ?? 'none'} ({(memory as any).gateway.activeReleaseVersion ?? 'idle'})
            </span>
          </div>
        </div>
      )}

      <div className="grid-4">
        <div className="card">
          <span className="muted" style={{ fontSize: 11 }}>CURRENT ATTEMPT</span>
          {memory.currentAttempt ? (
            <>
              <strong style={{ fontSize: 16 }}>{memory.currentAttempt.version}</strong>
              <div>{statusPill(memory.currentAttempt.status)}</div>
              <span className="muted" style={{ fontSize: 12 }}>{memory.currentAttempt.errorMessage || 'Recorded in attempts log'}</span>
            </>
          ) : (
            <span className="muted">None</span>
          )}
        </div>

        <div className="card">
          <span className="muted" style={{ fontSize: 11 }}>ACTIVE RELEASE (LIVE)</span>
          {memory.activeRelease ? (
            <>
              <strong style={{ fontSize: 16 }}>{memory.activeRelease.version}</strong>
              <div>{statusPill(memory.activeRelease.healthStatus)}</div>
              {memory.activeRelease.deployUrl && (
                <a className="mono" style={{ color: '#67e8f9' }} href={memory.activeRelease.deployUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={12} /> {memory.activeRelease.deployUrl}
                </a>
              )}
            </>
          ) : (
            <span className="muted">None</span>
          )}
        </div>

        <div className="card">
          <span className="muted" style={{ fontSize: 11 }}>LAST SUCCESSFUL</span>
          {memory.lastSuccessfulRelease ? (
            <>
              <strong style={{ fontSize: 16 }}>{memory.lastSuccessfulRelease.version}</strong>
              <span className="mono muted">{memory.lastSuccessfulRelease.gitCommit || 'local'}</span>
              <span className="mono muted">{memory.lastSuccessfulRelease.artifactChecksum.slice(0, 12)}...</span>
            </>
          ) : (
            <span className="muted">None</span>
          )}
        </div>

        <div className="card">
          <span className="muted" style={{ fontSize: 11 }}>PREVIOUS SUCCESSFUL (ROLLBACK)</span>
          {memory.previousSuccessfulRelease ? (
            <>
              <strong style={{ fontSize: 16 }}>{memory.previousSuccessfulRelease.version}</strong>
              <span className="mono muted">{memory.previousSuccessfulRelease.gitCommit || 'local'}</span>
              <span className="mono muted">{memory.previousSuccessfulRelease.artifactChecksum.slice(0, 12)}...</span>
            </>
          ) : (
            <span className="muted">None</span>
          )}
        </div>
      </div>

      {memory.previousSuccessfulRelease && (
        <div className="card">
          <h3>Safe Artifact Rollback Gate</h3>
          <label className="row muted" style={{ cursor: 'pointer' }}>
            <input type="checkbox" checked={ackDb} onChange={(e) => setAckDb(e.target.checked)} />
            I acknowledge artifact rollback verifies SHA-256 and restores the application ONLY — database migrations are NOT reverted automatically.
          </label>
          <div>
            <button
              className="btn btn-danger"
              disabled={busy || !memory.rollbackAvailable}
              onClick={() => doRollback(memory.previousSuccessfulRelease.id)}
            >
              <RotateCcw size={14} /> Roll Back to {memory.previousSuccessfulRelease.version}
            </button>
          </div>
        </div>
      )}

      {comparison && (
        <div className="card">
          <h3>Release Comparison: {comparison.from.version} → {comparison.to.version}</h3>
          <div className="row">
            <span className="pill pill-ok">+{comparison.addedFiles.length} added</span>
            <span className="pill pill-warn">~{comparison.modifiedFiles.length} modified</span>
            <span className="pill pill-err">-{comparison.deletedFiles.length} deleted</span>
            <span className="pill pill-info">Config changed: {comparison.configChanged ? 'Yes' : 'No'}</span>
            <span className="pill pill-info">Migrations changed: {comparison.migrationChanged ? 'Yes' : 'No'}</span>
          </div>
          <div className="mono muted">
            {comparison.modifiedFiles.map((f: string) => <div key={f}>M {f}</div>)}
            {comparison.addedFiles.map((f: string) => <div key={f}>A {f}</div>)}
            {comparison.deletedFiles.map((f: string) => <div key={f}>D {f}</div>)}
          </div>
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <h2>Immutable Releases ({memory.releases.length})</h2>
          {memory.releases.length === 0 ? (
            <p className="muted">No verified releases yet.</p>
          ) : (
            <table className="table">
              <thead><tr><th>Version</th><th>Health</th><th>Checksum</th><th>Action</th></tr></thead>
              <tbody>
                {memory.releases.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>{r.version}</strong>{' '}
                      {memory.activeRelease?.id === r.id && <span className="pill pill-ok">active</span>}
                    </td>
                    <td>{statusPill(r.healthStatus)}</td>
                    <td className="mono muted">{r.artifactChecksum.slice(0, 12)}</td>
                    <td>
                      {memory.activeRelease?.id !== r.id && r.rollbackAvailable && (
                        <button className="btn" disabled={busy} onClick={() => doRollback(r.id)}>
                          <RotateCcw size={13} /> Restore
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <h2>Deployment Attempt Log ({memory.attempts.length})</h2>
          {memory.attempts.length === 0 ? (
            <p className="muted">No deployment attempts yet.</p>
          ) : (
            <table className="table">
              <thead><tr><th>Version</th><th>Status</th><th>Time</th><th>Note</th></tr></thead>
              <tbody>
                {memory.attempts.map((a) => (
                  <tr key={a.id}>
                    <td><strong>{a.version}</strong></td>
                    <td>{statusPill(a.status)}</td>
                    <td className="muted mono">{new Date(a.createdAt).toLocaleTimeString()}</td>
                    <td className="muted">{a.errorMessage || a.securitySummary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  );
}
