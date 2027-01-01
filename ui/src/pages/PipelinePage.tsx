import React, { useState } from 'react';
import { Play, Square, RotateCw } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function PipelinePage({
  activeProject,
  runs,
  liveLog,
  busy,
  onRunPipeline,
  onRefresh,
  onNotify,
}: {
  activeProject: any;
  runs: any[];
  liveLog: string;
  busy: boolean;
  onRunPipeline: (approveInstall: boolean) => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [approveInstall, setApproveInstall] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const selectedRun = runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null;

  const cancelRun = async (runId: string) => {
    try {
      await apiRequest(`/api/pipeline/runs/${runId}/cancel`, { method: 'POST' });
      await onRefresh();
      onNotify('Pipeline cancellation requested.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  if (!activeProject) {
    return <div className="card">Select or connect a project first to run automated pipelines.</div>;
  }

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Automated Build, Test &amp; Security Pipeline</h1>
          <p>Real command execution for <strong>{activeProject.name}</strong> with timeouts, cancellation, and automatic secret masking.</p>
        </div>
        <div className="row">
          <label className="row muted" style={{ cursor: 'pointer' }}>
            <input type="checkbox" checked={approveInstall} onChange={(e) => setApproveInstall(e.target.checked)} />
            Approve dependency install if missing
          </label>
          <button className="btn btn-primary" disabled={busy} onClick={() => onRunPipeline(approveInstall)}>
            <Play size={15} /> {busy ? 'Running Pipeline...' : 'Run Full Pipeline'}
          </button>
        </div>
      </div>

      {liveLog && (
        <div className="card">
          <h3>Live Stream Output (Secret-Masked)</h3>
          <div className="log-box">{liveLog}</div>
        </div>
      )}

      {selectedRun ? (
        <div className="card">
          <div className="row">
            <h2>Run {selectedRun.id.slice(0, 8)}</h2>
            {statusPill(selectedRun.status)}
            <span className="muted mono">
              {selectedRun.durationMs != null ? `${(selectedRun.durationMs / 1000).toFixed(2)}s` : 'running...'}
            </span>
            <span className="spacer" />
            {selectedRun.status === 'running' && (
              <button className="btn btn-danger" onClick={() => cancelRun(selectedRun.id)}>
                <Square size={14} /> Cancel
              </button>
            )}
            <button className="btn" disabled={busy} onClick={() => onRunPipeline(approveInstall)}>
              <RotateCw size={14} /> Retry
            </button>
          </div>
          <p className="muted" style={{ margin: 0 }}>{selectedRun.summary}</p>

          {selectedRun.stages.map((st: any) => (
            <div key={st.id} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12 }}>
              <div className="row">
                <strong>{st.name}</strong>
                {statusPill(st.status)}
                <code className="mono muted">{st.commandDescription}</code>
                <span className="spacer" />
                <span className="muted mono">{st.durationMs != null ? `${st.durationMs} ms` : ''}</span>
              </div>
              <div className="muted" style={{ marginTop: 4 }}>{st.outputSummary}</div>
              {st.suggestedNextAction && (
                <div className="banner banner-warn" style={{ marginTop: 8 }}>
                  Next action: {st.suggestedNextAction}
                </div>
              )}
              {st.logs && (
                <details style={{ marginTop: 8 }} open={st.status === 'failed'}>
                  <summary style={{ cursor: 'pointer', color: '#94a3b8' }}>View Stage Logs</summary>
                  <div className="log-box" style={{ marginTop: 6 }}>{st.logs}</div>
                </details>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="card muted">No pipeline runs recorded for this project yet.</div>
      )}

      {runs.length > 1 && (
        <div className="card">
          <h3>Recent Pipeline Runs</h3>
          <table className="table">
            <thead>
              <tr><th>Run ID</th><th>Status</th><th>Trigger</th><th>Duration</th><th>Summary</th></tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => setSelectedRunId(r.id)}>
                  <td className="mono">{r.id.slice(0, 8)}</td>
                  <td>{statusPill(r.status)}</td>
                  <td>{r.trigger}</td>
                  <td className="mono">{r.durationMs != null ? `${(r.durationMs / 1000).toFixed(2)}s` : '—'}</td>
                  <td className="muted">{r.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
