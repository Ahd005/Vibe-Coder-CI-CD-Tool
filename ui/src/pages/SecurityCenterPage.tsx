import React, { useState } from 'react';
import { ShieldCheck, ScanSearch } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function SecurityCenterPage({
  activeProject,
  auditLogs,
  onRefresh,
  onNotify,
}: {
  activeProject: any;
  auditLogs: any[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [findings, setFindings] = useState<any[] | null>(null);
  const [universalReport, setUniversalReport] = useState<any>(null);
  const [networkMode, setNetworkMode] = useState<'local' | 'strict_offline'>(activeProject?.config?.networkMode ?? 'local');
  const [busy, setBusy] = useState(false);

  const runScan = async () => {
    if (!activeProject) return;
    setBusy(true);
    try {
      const [secRes, uniRes] = await Promise.all([
        apiRequest(`/api/projects/${activeProject.id}/security/scan`, { method: 'POST', body: '{}' }),
        apiRequest(`/api/projects/${activeProject.id}/security/scan-universal`, {
          method: 'POST',
          body: JSON.stringify({ networkMode }),
        }),
      ]);
      setFindings(secRes.findings);
      setUniversalReport(uniRes.report);
      await onRefresh();
      onNotify(uniRes.report.summary, uniRes.report.overallStatus === 'passed' ? 'ok' : 'err');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const toggleNetworkMode = async (mode: 'local' | 'strict_offline') => {
    setNetworkMode(mode);
    if (!activeProject) return;
    try {
      await apiRequest(`/api/projects/${activeProject.id}/config`, {
        method: 'PUT',
        body: JSON.stringify({ networkMode: mode }),
      });
      await onRefresh();
      onNotify(`Network execution policy set to ${mode === 'strict_offline' ? 'Strict Offline' : 'Local'}.`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Security Center &amp; Audit Log</h1>
          <p>Deny-by-default permissions, project boundary sandboxing, secret redaction, and full local audit trail.</p>
        </div>
        {activeProject && (
          <div className="row">
            <select
              className="field"
              style={{ width: 170 }}
              value={networkMode}
              onChange={(e) => void toggleNetworkMode(e.target.value as 'local' | 'strict_offline')}
            >
              <option value="local">Local mode</option>
              <option value="strict_offline">Strict offline mode</option>
            </select>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={runScan}>
              <ScanSearch size={15} /> Run security scan
            </button>
          </div>
        )}
      </div>

      {universalReport && (
        <div className="card">
          <div className="row">
            <h2>Scanner coverage ({universalReport.networkMode})</h2>
            {statusPill(universalReport.overallStatus)}
            <span className="muted">Coverage: {universalReport.coverageStatus}</span>
          </div>
          <p style={{ margin: 0 }}>{universalReport.summary}</p>
          <table className="table">
            <thead>
              <tr><th>Scanner</th><th>Ecosystem</th><th>Status</th><th>Cache</th><th>Summary</th></tr>
            </thead>
            <tbody>
              {universalReport.scanners.map((sc: any) => (
                <tr key={sc.scannerId}>
                  <td className="mono">{sc.scannerId}</td>
                  <td>{sc.ecosystem}</td>
                  <td>{statusPill(sc.status)}</td>
                  <td>{sc.cacheFreshness}</td>
                  <td className="muted">{sc.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {findings !== null && (
        <div className="card">
          <h3>Secret Scan Results ({findings.length})</h3>
          {findings.length === 0 ? (
            <div className="banner banner-ok">Clean! No exposed API keys, tokens, or hardcoded credentials found.</div>
          ) : (
            <table className="table">
              <thead><tr><th>Severity</th><th>Rule</th><th>File</th><th>Redacted Snippet</th></tr></thead>
              <tbody>
                {findings.map((f, i) => (
                  <tr key={i}>
                    <td>{statusPill(f.severity)}</td>
                    <td>{f.rule}</td>
                    <td className="mono">{f.filePath}:{f.line}</td>
                    <td className="mono muted">{f.snippet}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="card">
        <h2><ShieldCheck size={16} /> Audit Log ({auditLogs.length})</h2>
        <table className="table">
          <thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Outcome</th><th>Details</th></tr></thead>
          <tbody>
            {auditLogs.map((a) => (
              <tr key={a.id}>
                <td className="muted mono">{new Date(a.timestamp).toLocaleTimeString()}</td>
                <td><span className="pill pill-neutral">{a.actor}</span></td>
                <td className="mono">{a.action}</td>
                <td>{statusPill(a.outcome)}</td>
                <td className="muted">{a.details}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
