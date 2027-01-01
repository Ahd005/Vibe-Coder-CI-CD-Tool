import React, { useEffect, useState } from 'react';
import {
  Camera,
  Copy,
  Database,
  ExternalLink,
  Globe,
  Mail,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
} from 'lucide-react';
import { apiRequest, screenshotUrl } from '../api';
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
  const [readiness, setReadiness] = useState<any>(null);
  const [inspector, setInspector] = useState<any>(null);
  const [browserReports, setBrowserReports] = useState<any[]>([]);
  const [inspectorSearch, setInspectorSearch] = useState('');
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadReadinessAndInspector = async (pid: string, q = inspectorSearch) => {
    try {
      const qs = q.trim() ? `?q=${encodeURIComponent(q.trim())}` : '';
      const [rRes, iRes, bRes] = await Promise.all([
        apiRequest(`/api/projects/${pid}/preview/readiness`),
        apiRequest(`/api/projects/${pid}/preview/inspector${qs}`),
        apiRequest(`/api/projects/${pid}/browser-tests/reports`),
      ]);
      setReadiness(rRes.readiness);
      setInspector(iRes.inspector);
      setBrowserReports(bRes.reports ?? []);
    } catch {
      // ignore if project changed
    }
  };

  const runBrowserTests = async () => {
    if (!activeProject) return;
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/browser-tests/run`, { method: 'POST', body: '{}' });
      await loadReadinessAndInspector(activeProject.id);
      onNotify(`Playwright Browser Test (${res.report.status.toUpperCase()}): ${res.report.summary}`, res.report.status === 'passed' ? 'ok' : 'err');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (activeProject?.id) {
      void loadReadinessAndInspector(activeProject.id);
    }
  }, [activeProject?.id, preview?.running, preview?.sessionId]);

  if (!activeProject) {
    return <div className="card">Select a project to launch a VibeCI Safe Preview Environment.</div>;
  }

  const start = async () => {
    setBusy(true);
    setCleanupNotice(null);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/preview/start`, { method: 'POST', body: '{}' });
      onSetPreview(res.preview);
      await loadReadinessAndInspector(activeProject.id);
      onNotify(`Safe Preview running at ${res.preview.previewUrl} (isolated data, zero production effects).`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const resetData = async () => {
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/preview/reset-data`, { method: 'POST', body: '{}' });
      onSetPreview(res.preview);
      await loadReadinessAndInspector(activeProject.id);
      onNotify('Isolated preview database and sandbox captures reset to a fresh state.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      const stopRes = await apiRequest(`/api/projects/${activeProject.id}/preview/stop`, { method: 'POST', body: '{}' });
      const res = await apiRequest(`/api/projects/${activeProject.id}/preview/health`);
      onSetPreview(res.preview);
      await loadReadinessAndInspector(activeProject.id);
      const msg = stopRes.cleanup?.summary || 'Safe Preview stopped and temporary resources cleaned up.';
      setCleanupNotice(msg);
      onNotify(msg, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const refreshAll = async () => {
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/preview/health`);
      onSetPreview(res.preview);
      await loadReadinessAndInspector(activeProject.id);
    } finally {
      setBusy(false);
    }
  };

  const copyUrl = async () => {
    if (!preview?.previewUrl) return;
    await navigator.clipboard.writeText(preview.previewUrl);
    onNotify(`Copied ${preview.previewUrl} to clipboard.`, 'ok');
  };

  const liveUrl = preview?.previewUrl || preview?.frontendUrl;

  return (
    <>
      <div className="page-header">
        <div>
          <h1>VibeCI Safe Preview Environment</h1>
          <p>Runs your actual frontend &amp; backend inside a disposable workspace with isolated DB and sandboxed external services.</p>
        </div>
        <div className="row">
          <button
            className="btn btn-primary"
            disabled={busy || (readiness && !readiness.readyToLaunch)}
            onClick={start}
          >
            <Play size={15} /> {preview?.running ? 'Restart Preview' : 'Start Safe Preview'}
          </button>
          {preview?.running && (
            <>
              <button className="btn btn-primary" disabled={busy} onClick={runBrowserTests}>
                <Camera size={14} /> Run Browser Tests &amp; Screenshots
              </button>
              <button className="btn" disabled={busy} onClick={refreshAll}>
                <RefreshCw size={14} /> Refresh Health &amp; Inspector
              </button>
              <button className="btn" disabled={busy} onClick={resetData}>
                <RotateCcw size={14} /> Reset Test Data
              </button>
              <button className="btn btn-danger" disabled={busy} onClick={stop}>
                <Square size={14} /> Stop Preview
              </button>
            </>
          )}
        </div>
      </div>

      {/* Permanent Safe Preview Safety Banner */}
      <div className="banner banner-ok">
        <strong><ShieldCheck size={14} style={{ verticalAlign: 'middle' }} /> LOCAL PREVIEW – ISOLATED DATA – NO PRODUCTION EFFECTS</strong>
        {' · '}Original database protected · Production <code className="mono">.env</code> excluded · Separate browser origin from VibeCI API.
      </div>

      {cleanupNotice && (
        <div className="banner banner-ok">
          <strong>Cleanup Verified:</strong> {cleanupNotice}
        </div>
      )}

      {/* Prominent Local Application URL Bar */}
      {preview?.running && liveUrl && (
        <div className="card" style={{ borderColor: 'rgba(34, 211, 238, 0.45)', background: 'linear-gradient(135deg, #0f172a, #111c36)' }}>
          <div className="row">
            <div>
              <div className="muted" style={{ fontSize: 11, letterSpacing: '0.06em' }}>YOUR LOCAL APPLICATION URL ({preview.lifecycleState})</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: '#67e8f9', marginTop: 2 }} className="mono">
                {liveUrl}
              </div>
              <div className="muted mono" style={{ fontSize: 11, marginTop: 4 }}>
                Session: {preview.sessionId?.slice(0, 8)} · Health: {preview.healthEndpoint} · Sandbox: {preview.sandboxUrl}
              </div>
            </div>
            <span className="spacer" />
            <button className="btn" onClick={copyUrl}>
              <Copy size={14} /> Copy URL
            </button>
            <a className="btn btn-primary" href={liveUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} /> Open Application
            </a>
          </div>
        </div>
      )}

      {/* Preview Readiness Report (especially visible before launch or when blocked) */}
      {readiness && (
        <div className="card">
          <div className="row">
            <h2><ShieldCheck size={16} /> Preview Readiness &amp; Isolation Report</h2>
            {statusPill(readiness.readyToLaunch ? 'ready' : 'blocked')}
            <span className="muted">Execution Mode: <strong>{readiness.executionMode}</strong></span>
          </div>
          {readiness.blockedReason && (
            <div className="banner banner-err">
              <strong>Launch Blocked (Fail-Closed):</strong> {readiness.blockedReason}
            </div>
          )}
          <div className="grid-2">
            {readiness.safetyChecks?.map((c: any, idx: number) => (
              <div key={idx} className="row" style={{ borderBottom: '1px solid var(--border)', paddingBottom: 6 }}>
                {statusPill(c.status === 'pass' ? 'passed' : c.status === 'warn' ? 'warning' : 'blocked')}
                <strong>{c.check}:</strong>
                <span className="muted" style={{ flex: 1 }}>{c.detail}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Component Health Cards */}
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
          <span className="muted">Isolated Test Database</span>
          <div>{statusPill(preview?.databaseStatus ?? 'not_used')}</div>
          <span className="muted" style={{ fontSize: 12 }}>
            {preview?.migrationsApplied?.length ? `Migrations: ${preview.migrationsApplied.join(', ')}` : preview?.databaseNote}
          </span>
        </div>
      </div>

      {/* Preview Data Inspector & External Sandbox Services */}
      {preview?.running && inspector && (
        <div className="grid-2">
          <div className="card">
            <div className="row">
              <h2><Database size={16} /> Preview Data Inspector (Isolated DB Only)</h2>
              <span className="spacer" />
              <span className="pill pill-ok">Original DB: Untouched</span>
            </div>
            <div className="row" style={{ fontSize: 12 }}>
              <span className="pill pill-ok">Real Payment: Not Performed</span>
              <span className="pill pill-ok">Real Email: Not Sent</span>
              <span className="pill pill-info">Temp Files: {inspector.temporaryFilesCount}</span>
              <input
                className="input"
                style={{ width: 180, padding: '4px 8px' }}
                placeholder="Search preview rows..."
                value={inspectorSearch}
                onChange={(e) => {
                  setInspectorSearch(e.target.value);
                  void loadReadinessAndInspector(activeProject.id, e.target.value);
                }}
              />
            </div>
            {inspector.tables?.length ? (
              <>
                <div className="grid-4">
                  {inspector.tables.map((t: any) => (
                    <div key={t.name} style={{ background: 'var(--surface-2)', padding: 10, borderRadius: 8, border: '1px solid var(--border)' }}>
                      <div className="metric-value" style={{ fontSize: 20 }}>{t.rowCount}</div>
                      <div className="mono muted">{t.name}</div>
                    </div>
                  ))}
                </div>
                {inspector.tables.map((t: any) => (
                  <details key={`rows-${t.name}`}>
                    <summary style={{ cursor: 'pointer', color: '#94a3b8' }}>
                      Inspect rows in <code className="mono">{t.name}</code> ({t.rowCount})
                    </summary>
                    <div className="log-box" style={{ marginTop: 6 }}>
                      {JSON.stringify(t.sampleRows, null, 2)}
                    </div>
                  </details>
                ))}
              </>
            ) : (
              <p className="muted">No tables created in isolated preview database yet. Interact with the app above, then click Refresh Inspector.</p>
            )}
          </div>

          <div className="card">
            <h2><Mail size={16} /> Sandboxed External Services &amp; Captures</h2>
            <div className="row">
              {(preview.externalServices ?? []).filter((s: any) => s.detected || s.capturedCount > 0).map((s: any) => (
                <span key={s.service} className="pill pill-info" title={s.note}>
                  {s.service}: {s.mode} ({s.capturedCount})
                </span>
              ))}
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              Captured Payments: <strong>{inspector.capturedEvents.payments.length}</strong> ·
              Captured Emails: <strong>{inspector.capturedEvents.emails.length}</strong> ·
              SMS: <strong>{inspector.capturedEvents.sms.length}</strong> ·
              Shipments: <strong>{inspector.capturedEvents.shipments.length}</strong> ·
              Webhooks: <strong>{inspector.capturedEvents.webhooks.length}</strong>
            </div>
            <div className="log-box" style={{ maxHeight: 200 }}>
              {[
                ...inspector.capturedEvents.payments,
                ...inspector.capturedEvents.emails,
                ...inspector.capturedEvents.sms,
                ...inspector.capturedEvents.shipments,
                ...inspector.capturedEvents.webhooks,
              ]
                .map((ev: any) => `[${ev.type.toUpperCase()}] ${ev.summary}`)
                .join('\n') || 'No sandbox payment, email, SMS, shipment, or webhook events captured yet.'}
            </div>
          </div>
        </div>
      )}

      {/* Latest Playwright Browser Test Report & Screenshots */}
      {browserReports[0] && (
        <div className="card">
          <div className="row">
            <h2><Camera size={16} /> Playwright Visual Browser Testing ({browserReports[0].browserEngine})</h2>
            {statusPill(browserReports[0].status)}
            <span className="muted">{browserReports[0].summary}</span>
          </div>
          <div className="row" style={{ fontSize: 12 }}>
            <span className="pill pill-neutral">Pages: {browserReports[0].pagesVisited.length}</span>
            <span className={`pill ${browserReports[0].consoleErrors.length ? 'pill-err' : 'pill-ok'}`}>Console Errors: {browserReports[0].consoleErrors.length}</span>
            <span className={`pill ${browserReports[0].failedNetworkRequests.length ? 'pill-err' : 'pill-ok'}`}>Failed Requests: {browserReports[0].failedNetworkRequests.length}</span>
            <span className={`pill ${browserReports[0].brokenImages.length ? 'pill-err' : 'pill-ok'}`}>Broken Images: {browserReports[0].brokenImages.length}</span>
          </div>
          {browserReports[0].screenshots?.length > 0 && (
            <div className="grid-4">
              {browserReports[0].screenshots.map((shot: any) => (
                <div key={shot.id} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 8, background: '#070b15' }}>
                  <img
                    src={screenshotUrl(activeProject.id, browserReports[0].id, shot.fileName)}
                    alt={`${shot.label} (${shot.viewport})`}
                    style={{ width: '100%', height: 120, objectFit: 'cover', borderRadius: 6 }}
                  />
                  <div className="row" style={{ marginTop: 6, fontSize: 11 }}>
                    <strong>{shot.label}</strong>
                    <span className="pill pill-neutral">{shot.viewport}</span>
                    {shot.visualChangedFromPrevious === true && <span className="pill pill-warn">Visual Diff</span>}
                    {shot.visualChangedFromPrevious === false && <span className="pill pill-ok">No Visual Change</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Embedded Live Browser Frame */}
      {preview?.running && liveUrl && (
        <div className="card">
          <div className="row">
            <h2><Globe size={16} /> Live Application Preview</h2>
            <span className="spacer" />
            <a className="btn" href={liveUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} /> Open Full Tab
            </a>
          </div>
          <iframe className="preview-frame" src={liveUrl} title="VibeCI Safe Preview" />
        </div>
      )}

      {/* Endpoint Probing & Runtime Logs */}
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
            <p className="muted">Start Safe Preview to probe frontend and backend endpoints.</p>
          )}
        </div>

        <div className="card">
          <h3>Runtime Errors ({preview?.runtimeErrors?.length ?? 0}) &amp; Masked Logs</h3>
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
