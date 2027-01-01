import React from 'react';
import { Copy, Download } from 'lucide-react';
import { downloadReportUrl } from '../api';
import { statusPill } from './DashboardPage';

export function IssuesPage({
  activeProject,
  issues,
  repairPrompt,
  onNotify,
}: {
  activeProject: any;
  issues: any[];
  repairPrompt: string;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  if (!activeProject) return <div className="card">Select a project to inspect diagnostic reports.</div>;

  const copyPrompt = async () => {
    await navigator.clipboard.writeText(repairPrompt);
    onNotify('Copied secret-masked AI repair prompt to clipboard!', 'ok');
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Issues &amp; Diagnostic Reports</h1>
          <p>Structured findings generated strictly from real build, test, preview, and security scan outputs.</p>
        </div>
        <div className="row">
          <button className="btn btn-primary" onClick={copyPrompt}>
            <Copy size={14} /> Copy AI Repair Prompt
          </button>
          <a className="btn" href={downloadReportUrl(activeProject.id, 'html')} target="_blank" rel="noreferrer">
            <Download size={14} /> HTML Report
          </a>
          <a className="btn" href={downloadReportUrl(activeProject.id, 'markdown')} target="_blank" rel="noreferrer">
            <Download size={14} /> Markdown
          </a>
          <a className="btn" href={downloadReportUrl(activeProject.id, 'json')} target="_blank" rel="noreferrer">
            <Download size={14} /> JSON
          </a>
        </div>
      </div>

      {issues.length === 0 ? (
        <div className="card banner banner-ok">No open or historical diagnostic issues for {activeProject.name}.</div>
      ) : (
        issues.map((iss) => (
          <div key={iss.id} className="card">
            <div className="row">
              {statusPill(iss.severity)}
              <strong>{iss.id} — {iss.category}</strong>
              {statusPill(iss.status)}
              {iss.filePath && <code className="mono muted">{iss.filePath}{iss.line ? `:${iss.line}` : ''}</code>}
            </div>
            <p style={{ margin: 0 }}>{iss.description}</p>
            <div className="grid-2" style={{ fontSize: 13 }}>
              <div>
                <div className="muted"><strong>Root Cause:</strong> {iss.rootCause}</div>
                <div className="muted" style={{ marginTop: 4 }}><strong>Production Impact:</strong> {iss.productionImpact}</div>
                <div className="muted" style={{ marginTop: 4 }}><strong>Reproduction:</strong> {iss.reproductionSteps}</div>
              </div>
              <div>
                <div className="muted"><strong>Recommended Solution:</strong> {iss.recommendedSolution}</div>
                <div className="muted" style={{ marginTop: 4 }}><strong>Suggested Fix:</strong> {iss.suggestedFix}</div>
                <div className="muted" style={{ marginTop: 4 }}><strong>Verification:</strong> {iss.verificationProcedure}</div>
              </div>
            </div>
          </div>
        ))
      )}

      <div className="card">
        <h3>Copyable AI Repair Brief (Zero Full Source Dump · Secrets Redacted)</h3>
        <div className="log-box">{repairPrompt}</div>
      </div>
    </>
  );
}
