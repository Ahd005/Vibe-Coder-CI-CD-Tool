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

  const copyText = async (txt: string, label: string) => {
    await navigator.clipboard.writeText(txt);
    onNotify(`Copied ${label} to clipboard (secrets redacted).`, 'ok');
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Issues &amp; One-Click AI Repair Prompts</h1>
          <p>Distinguishes observed CI/CD facts from analysis hypotheses. Copy a ready-to-paste fix prompt for any issue without an API key.</p>
        </div>
        <div className="row">
          <button className="btn btn-primary" onClick={() => copyText(repairPrompt, 'full AI repair prompt')}>
            <Copy size={14} /> Copy All Issues Prompt
          </button>
          <a className="btn" href={downloadReportUrl(activeProject.id, 'html')} target="_blank" rel="noreferrer">
            <Download size={14} /> HTML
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
              <span className="spacer" />
              {iss.repairPrompt && (
                <button className="btn btn-primary" onClick={() => copyText(iss.repairPrompt, `AI Fix Prompt for ${iss.id}`)}>
                  <Copy size={13} /> Copy AI Fix Prompt
                </button>
              )}
            </div>
            <p style={{ margin: 0 }}>{iss.description}</p>
            <div className="grid-2" style={{ fontSize: 13 }}>
              <div>
                <div className="muted"><strong>Observed Fact (Evidence):</strong> {iss.observedFact || iss.description}</div>
                <div className="muted" style={{ marginTop: 4 }}><strong>AI / Diagnostic Hypothesis (Verify):</strong> {iss.aiHypothesis || iss.rootCause}</div>
                <div className="muted" style={{ marginTop: 4 }}><strong>Production Impact:</strong> {iss.productionImpact}</div>
              </div>
              <div>
                <div className="muted"><strong>Recommended Solution:</strong> {iss.recommendedSolution}</div>
                <div className="muted" style={{ marginTop: 4 }}><strong>Verification Command:</strong> {iss.verificationProcedure}</div>
                <div className="muted" style={{ marginTop: 4 }}><strong>Reproduction:</strong> {iss.reproductionSteps}</div>
              </div>
            </div>
          </div>
        ))
      )}

      <div className="card">
        <h3>Project-Wide AI Repair Prompt (Zero Full Source Dump · Secrets Redacted)</h3>
        <div className="log-box">{repairPrompt}</div>
      </div>
    </>
  );
}
