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
  memory: { currentDeployment: any; lastSuccessfulDeployment: any; history: any[] };
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [ackDb, setAckDb] = useState(false);
  const [comparison, setComparison] = useState<any>(null);
  const [busy, setBusy] = useState(false);

  if (!activeProject) return <div className="card">Select a project to inspect deployment memory and rollbacks.</div>;

  const doRollback = async (targetDeploymentId?: string) => {
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/rollback`, {
        method: 'POST',
        body: JSON.stringify({
          targetDeploymentId,
          approvedByUser: true,
          acknowledgeDatabaseNotRolledBack: ackDb,
        }),
      });
      await onRefresh();
      onNotify(`Rolled back to ${res.restoredDeployment.version}. ${res.databaseNotice}`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const comparePrevCurrent = async () => {
    if (!memory.lastSuccessfulDeployment || !memory.currentDeployment) return;
    const res = await apiRequest(
      `/api/projects/${activeProject.id}/deployments/compare?from=${memory.lastSuccessfulDeployment.id}&to=${memory.currentDeployment.id}`
    );
    setComparison(res.comparison);
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Deployment Memory &amp; Smart Rollback</h1>
          <p>Persistent SQLite deployment memory tracks both your current deployment and last known-good version.</p>
        </div>
        {memory.currentDeployment && memory.lastSuccessfulDeployment && memory.currentDeployment.id !== memory.lastSuccessfulDeployment.id && (
          <button className="btn" onClick={comparePrevCurrent}>
            <GitCompare size={14} /> Compare Previous vs Current
          </button>
        )}
      </div>

      <div className="grid-2">
        <div className="card">
          <h2>CURRENT DEPLOYMENT</h2>
          {memory.currentDeployment ? (
            <>
              <div className="row">
                <strong style={{ fontSize: 18 }}>{memory.currentDeployment.version}</strong>
                {statusPill(memory.currentDeployment.status)}
                {statusPill(memory.currentDeployment.healthStatus)}
              </div>
              <div className="mono muted">Commit: {memory.currentDeployment.gitCommit || 'local'} · Branch: {memory.currentDeployment.gitBranch || 'n/a'}</div>
              <div className="mono muted">Checksum: {memory.currentDeployment.artifactChecksum.slice(0, 16)}...</div>
              <div className="muted">Deployed: {memory.currentDeployment.deployedAt}</div>
              {memory.currentDeployment.deployUrl && (
                <a className="btn" style={{ width: 'fit-content' }} href={memory.currentDeployment.deployUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={14} /> Open {memory.currentDeployment.deployUrl}
                </a>
              )}
            </>
          ) : (
            <p className="muted">No deployment recorded yet.</p>
          )}
        </div>

        <div className="card">
          <h2>LAST SUCCESSFUL DEPLOYMENT</h2>
          {memory.lastSuccessfulDeployment ? (
            <>
              <div className="row">
                <strong style={{ fontSize: 18 }}>{memory.lastSuccessfulDeployment.version}</strong>
                {statusPill(memory.lastSuccessfulDeployment.rollbackAvailable ? 'ready' : 'blocked')}
              </div>
              <div className="mono muted">Commit: {memory.lastSuccessfulDeployment.gitCommit || 'local'} · Checksum: {memory.lastSuccessfulDeployment.artifactChecksum.slice(0, 16)}...</div>
              <div className="muted">Deployed: {memory.lastSuccessfulDeployment.deployedAt}</div>
              <label className="row muted" style={{ marginTop: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={ackDb} onChange={(e) => setAckDb(e.target.checked)} />
                I understand artifact rollback does NOT automatically revert database migrations.
              </label>
              <button
                className="btn btn-danger"
                style={{ width: 'fit-content' }}
                disabled={busy || !memory.lastSuccessfulDeployment.rollbackAvailable}
                onClick={() => doRollback(memory.lastSuccessfulDeployment.id)}
              >
                <RotateCcw size={14} /> Roll Back to {memory.lastSuccessfulDeployment.version}
              </button>
            </>
          ) : (
            <p className="muted">No previous successful deployment available.</p>
          )}
        </div>
      </div>

      {comparison && (
        <div className="card">
          <h3>Deployment Comparison: {comparison.from.version} → {comparison.to.version}</h3>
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

      <div className="card">
        <h2>Complete Deployment History ({memory.history.length})</h2>
        {memory.history.length === 0 ? (
          <p className="muted">Deployment history is empty.</p>
        ) : (
          <table className="table">
            <thead>
              <tr><th>Version</th><th>Status</th><th>Health</th><th>Commit</th><th>Checksum</th><th>Timestamp</th><th>Action</th></tr>
            </thead>
            <tbody>
              {memory.history.map((d) => (
                <tr key={d.id}>
                  <td><strong>{d.version}</strong> {d.isCurrent && <span className="pill pill-info">current</span>}</td>
                  <td>{statusPill(d.status)}</td>
                  <td>{statusPill(d.healthStatus)}</td>
                  <td className="mono">{d.gitCommit || 'local'}</td>
                  <td className="mono muted">{d.artifactChecksum.slice(0, 12)}</td>
                  <td className="muted">{new Date(d.deployedAt).toLocaleString()}</td>
                  <td>
                    {!d.isCurrent && d.rollbackAvailable && (
                      <button className="btn" disabled={busy} onClick={() => doRollback(d.id)}>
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
    </>
  );
}
