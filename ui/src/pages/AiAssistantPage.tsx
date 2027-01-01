import React, { useState } from 'react';
import { Bot, Check, PlugZap, Sparkles, X } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function AiAssistantPage({
  activeProject,
  configs,
  fixes,
  mcpCommand,
  onRefresh,
  onNotify,
}: {
  activeProject: any;
  configs: any[];
  fixes: any[];
  mcpCommand: string;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const activeCfg = configs[0];
  const [provider, setProvider] = useState(activeCfg?.provider ?? 'ollama');
  const [model, setModel] = useState(activeCfg?.model ?? 'llama3.2');
  const [endpoint, setEndpoint] = useState(activeCfg?.endpoint ?? 'http://127.0.0.1:11434');
  const [apiKey, setApiKey] = useState('');
  const [allowLogs, setAllowLogs] = useState(activeCfg?.allowLogs ?? true);
  const [allowCodeSnippets, setAllowCodeSnippets] = useState(activeCfg?.allowCodeSnippets ?? false);
  const [diagnosis, setDiagnosis] = useState<string>('');
  const [busy, setBusy] = useState(false);

  const saveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiRequest('/api/ai/configs', {
        method: 'POST',
        body: JSON.stringify({ provider, model, endpoint, apiKey: apiKey || undefined, allowLogs, allowCodeSnippets }),
      });
      setApiKey('');
      await onRefresh();
      onNotify('AI provider configuration saved (API key encrypted at rest).', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const testConn = async () => {
    setBusy(true);
    try {
      const res = await apiRequest('/api/ai/test', { method: 'POST', body: JSON.stringify({}) });
      onNotify(res.message, res.ok ? 'ok' : 'err');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const runDiagnosis = async () => {
    if (!activeProject) return;
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/ai/diagnose`, { method: 'POST' });
      setDiagnosis(`[Provider: ${res.diagnosis.provider}]\n\n${res.diagnosis.summary}`);
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const applyFix = async (proposalId: string) => {
    if (!window.confirm('Approve and apply this targeted patch to your project file, then re-run verification tests?')) return;
    setBusy(true);
    try {
      const res = await apiRequest(`/api/fixes/${proposalId}/apply`, {
        method: 'POST',
        body: JSON.stringify({ approvedByUser: true, rerunValidation: true }),
      });
      await onRefresh();
      onNotify(
        `Applied fix ${proposalId}. Re-validation pipeline ${res.validationPassed ? 'PASSED' : 'FAILED'}.`,
        res.validationPassed ? 'ok' : 'err'
      );
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const rejectFix = async (proposalId: string) => {
    await apiRequest(`/api/fixes/${proposalId}/reject`, { method: 'POST' });
    await onRefresh();
    onNotify(`Rejected fix proposal ${proposalId}.`, 'ok');
  };

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        vibeci: {
          command: 'node',
          args: [mcpCommand.replace(/^node\s+"?|"$/g, '')],
        },
      },
    },
    null,
    2
  );

  return (
    <>
      <div className="page-header">
        <div>
          <h1>AI Assistant &amp; MCP Integration</h1>
          <p>Connect Antigravity, Cursor, Claude Code, or Windsurf via MCP, or configure an optional local/cloud AI provider.</p>
        </div>
        {activeProject && (
          <button className="btn btn-primary" disabled={busy} onClick={runDiagnosis}>
            <Sparkles size={15} /> Generate AI Diagnosis
          </button>
        )}
      </div>

      <div className="grid-2">
        <form className="card" onSubmit={saveConfig}>
          <h2><Bot size={16} /> AI Provider Adapter</h2>
          <select className="field" value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="ollama">Ollama (Local Offline Model)</option>
            <option value="gemini">Google Gemini API</option>
            <option value="openai">OpenAI API</option>
            <option value="claude">Anthropic Claude API</option>
            <option value="openai-compatible">OpenAI-Compatible Endpoint</option>
          </select>
          <input className="input" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model name (e.g. llama3.2, gemini-2.5-flash)" />
          <input className="input" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="Endpoint URL" />
          <input
            className="input"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={activeCfg?.hasApiKey ? `Saved encrypted key (${activeCfg.maskedApiKey}) — leave blank to keep` : 'API Key (optional for Ollama)'}
          />
          <label className="row muted">
            <input type="checkbox" checked={allowLogs} onChange={(e) => setAllowLogs(e.target.checked)} />
            Allow sending secret-masked error logs to AI provider
          </label>
          <label className="row muted">
            <input type="checkbox" checked={allowCodeSnippets} onChange={(e) => setAllowCodeSnippets(e.target.checked)} />
            Allow sending minimal failing code snippets (never full repo)
          </label>
          <div className="row">
            <button className="btn btn-primary" disabled={busy}>Save Encrypted Config</button>
            <button className="btn" type="button" disabled={busy} onClick={testConn}>
              <PlugZap size={14} /> Test Connection
            </button>
          </div>
        </form>

        <div className="card">
          <h2>MCP Server Configuration (Antigravity / Cursor / Claude)</h2>
          <p className="muted" style={{ margin: 0 }}>
            Add this stdio MCP server to let your AI coding assistant inspect real CI/CD failures, propose targeted patches, and validate changes without ever auto-deploying.
          </p>
          <div className="log-box">{mcpSnippet}</div>
          <div className="muted" style={{ fontSize: 12 }}>
            Exposed MCP tools: <code className="mono">inspect_project, analyse_project, run_build, run_tests, inspect_application, get_error_report, propose_code_fix, validate_code_changes, get_deployment_preview, get_deployment_history, request_deployment_approval</code>
          </div>
        </div>
      </div>

      {diagnosis && (
        <div className="card">
          <h3>AI Diagnostic Analysis</h3>
          <div className="log-box">{diagnosis}</div>
        </div>
      )}

      <div className="card">
        <h2>Proposed Code Fixes (Developer Approval Required)</h2>
        {fixes.length === 0 ? (
          <p className="muted">No fix proposals pending. When an AI coding assistant calls <code className="mono">propose_code_fix</code> via MCP, it appears here for your review.</p>
        ) : (
          fixes.map((f) => (
            <div key={f.id} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12 }}>
              <div className="row">
                <strong>{f.id} — {f.title}</strong>
                {statusPill(f.status)}
                <code className="mono muted">{f.filePath}</code>
                <span className="spacer" />
                {f.status === 'proposed' && (
                  <>
                    <button className="btn btn-success" disabled={busy} onClick={() => applyFix(f.id)}>
                      <Check size={14} /> Approve, Apply &amp; Retest
                    </button>
                    <button className="btn btn-danger" disabled={busy} onClick={() => rejectFix(f.id)}>
                      <X size={14} /> Reject
                    </button>
                  </>
                )}
              </div>
              <p className="muted" style={{ margin: '6px 0' }}>{f.explanation}</p>
              <div className="grid-2">
                <div className="log-box">- {f.searchBlock}</div>
                <div className="log-box">+ {f.replaceBlock}</div>
              </div>
            </div>
          ))
        )}
      </div>
    </>
  );
}
