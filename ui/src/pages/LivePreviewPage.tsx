import React, { useState } from 'react';
import { ExternalLink, Globe, Play, RefreshCw, Square } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function LivePreviewPage({
  activeProject,
  preview,
  onSetPreview,
  onNotify,
}: {
  activeProject: any;
  preview: any;
  onSetPreview: (p: any) => void;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [busy, setBusy] = useState(false);

  if (!activeProject) {
    return <div className="card">Select a project to launch a live preview.</div>;
  }

  const start = async () => {
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/preview/start`, { method: 'POST' });
      onSetPreview(res.preview);
      onNotify('Live preview started.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await apiRequest(`/api/projects/${activeProject.id}/preview/stop`, { method: 'POST' });
      const res = await apiRequest(`/api/projects/${activeProject.id}/preview/health`);
      onSetPreview(res.preview);
      onNotify('Live preview stopped and temporary SQLite database cleaned up.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const refreshHealth = async () => {
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/preview/health`);
      onSetPreview(res.preview);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Full Application Live Preview</h1>
          <p>Runs your real frontend &amp; backend on loopback with database-specific isolation adapters.</p>
        </div>
        <div className="row">
          <button className="btn btn-primary" disabled={busy} onClick={start}>
            <Play size={15} /> {preview?.running ? 'Restart Preview' : 'Start Live Preview'}
          </button>
          {preview?.running && (
            <>
              <button className="btn" disabled={busy} onClick={refreshHealth}>
                <RefreshCw size={15} /> Re-check Health
              </button>
              <button className="btn btn-danger" disabled={busy} onClick={stop}>
                <Square size={15} /> Stop Preview
              </button>
            </>
          )}
        </div>
      </div>

      {preview && !preview.sandboxAvailable && (
        <div className="banner banner-warn">
          <strong>Execution Mode: {preview.executionMode}</strong> — Not container-sandboxed (Docker not installed). Process runs locally under your OS account.
        </div>
      )}

      {preview?.databaseNote && (
        <div className={`banner ${preview.databaseStatus === 'unconfigured_external' ? 'banner-warn' : 'banner-ok'}`}>
          <strong>Database Isolation ({preview.databaseStatus}):</strong> {preview.databaseNote}
        </div>
      )}

      <div className="grid-4">
        <div className="card">
          <span className="muted">Frontend</span>
          <div>{statusPill(preview?.frontendStatus ?? 'not_configured')}</div>
          <span className="mono muted">{preview?.frontendUrl || 'Not running'}</span>
        </div>
        <div className="card">
          <span className="muted">Backend &amp; Process</span>
          <div className="row">{statusPill(preview?.backendStatus ?? 'not_configured')} {statusPill(preview?.processStatus ?? 'stopped')}</div>
          <span className="mono muted">{preview?.backendPid ? `PID ${preview.backendPid}` : 'Not running'}</span>
        </div>
        <div className="card">
          <span className="muted">API Health</span>
          <div>{statusPill(preview?.apiStatus ?? 'unknown')}</div>
          <span className="muted">{preview?.checkedEndpoints?.length ?? 0} endpoint(s) probed</span>
        </div>
        <div className="card">
          <span className="muted">Database Adapter</span>
          <div>{statusPill(preview?.databaseStatus ?? 'not_used')}</div>
          <span className="mono muted" style={{ wordBreak: 'break-all' }}>{preview?.isolatedDbPath || 'No temp SQLite file'}</span>
        </div>
      </div>

      {preview?.running && preview?.frontendUrl && (
        <div className="card">
          <div className="row">
            <h2><Globe size={16} /> Running Application Preview</h2>
            <span className="spacer" />
            <a className="btn" href={preview.frontendUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} /> Open in Browser
            </a>
          </div>
          <iframe className="preview-frame" src={preview.frontendUrl} title="Live Application Preview" />
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <h3>Endpoint Inspection</h3>
          {preview?.checkedEndpoints?.length ? (
            <table className="table">
              <thead><tr><th>URL</th><th>Status</th><th>Latency</th></tr></thead>
              <tbody>
                {preview.checkedEndpoints.map((ep: any, idx: number) => (
                  <tr key={idx}>
                    <td className="mono">{ep.url}</td>
                    <td>{ep.ok ? <span className="pill pill-ok">HTTP {ep.status}</span> : <span className="pill pill-err">{ep.status ?? ep.error}</span>}</td>
                    <td className="mono">{ep.latencyMs} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">Start Live Preview to probe frontend and API endpoints.</p>
          )}
        </div>

        <div className="card">
          <h3>Runtime Errors ({preview?.runtimeErrors?.length ?? 0}) &amp; Logs</h3>
          {preview?.runtimeErrors?.length > 0 && (
            <div className="banner banner-err">
              {preview.runtimeErrors.slice(-5).map((e: any, i: number) => (
                <div key={i} className="mono">[{e.source}] {e.message}</div>
              ))}
            </div>
          )}
          <div className="log-box">{preview?.recentLogs?.join('\n') || 'No runtime logs yet.'}</div>
        </div>
      </div>
    </>
  );
}
