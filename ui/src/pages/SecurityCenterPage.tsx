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
  const [busy, setBusy] = useState(false);

  const runScan = async () => {
    if (!activeProject) return;
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/security/scan`, { method: 'POST' });
      setFindings(res.findings);
      await onRefresh();
      onNotify(`Secret scan finished: ${res.findings.length} finding(s).`, res.findings.length === 0 ? 'ok' : 'err');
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
          <h1>Security Center &amp; Audit Log</h1>
          <p>Deny-by-default permissions, project boundary sandboxing, secret redaction, and full local audit trail.</p>
        </div>
        {activeProject && (
          <button className="btn btn-primary" disabled={busy} onClick={runScan}>
            <ScanSearch size={15} /> Scan Project for Exposed Secrets
          </button>
        )}
      </div>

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
