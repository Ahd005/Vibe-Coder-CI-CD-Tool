import React, { useState } from 'react';
import { Bot, Check, PlugZap, RotateCcw, Sparkles, X } from 'lucide-react';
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
  const [storageMode, setStorageMode] = useState<'os_vault' | 'session_only'>(activeCfg?.storageMode ?? 'os_vault');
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
        body: JSON.stringify({ provider, model, endpoint, apiKey: apiKey || undefined, storageMode, allowLogs, allowCodeSnippets }),
      });
      setApiKey('');
      await onRefresh();
      onNotify('AI provider config saved (API key stored in OS vault outside SQLite).', 'ok');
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
    if (!window.confirm('Approve and apply this targeted patch (a backup will be saved so you can revert) and re-run tests?')) return;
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

  const revertFix = async (proposalId: string) => {
    if (!window.confirm(`Revert applied fix ${proposalId} back to the pre-patch backup?`)) return;
    setBusy(true);
    try {
      await apiRequest(`/api/fixes/${proposalId}/revert`, {
        method: 'POST',
        body: JSON.stringify({ approvedByUser: true }),
      });
      await onRefresh();
      onNotify(`Reverted patch ${proposalId} cleanly from backup.`, 'ok');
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
          <h1>AI Assistant, Code Change Review &amp; MCP</h1>
          <p>Shared-service MCP server for Antigravity, Cursor, Claude Code &amp; Windsurf. Optional local/cloud LLM providers.</p>
        </div>
        {activeProject && (
          <button className="btn btn-primary" disabled={busy} onClick={runDiagnosis}>
            <Sparkles size={15} /> Generate AI Diagnosis
          </button>
        )}
      </div>

      <div className="grid-2">
        <form className="card" onSubmit={saveConfig}>
          <h2><Bot size={16} /> Optional AI Provider Adapter</h2>
          <select className="field" value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="ollama">Ollama (Local Offline Model)</option>
            <option value="gemini">Google Gemini API</option>
            <option value="openai">OpenAI API</option>
            <option value="claude">Anthropic Claude API</option>
            <option value="openai-compatible">OpenAI-Compatible Endpoint</option>
          </select>
          <input className="input" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model name" />
          <input className="input" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="Endpoint URL" />
          <input
            className="input"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={activeCfg?.hasApiKey ? `Saved in OS vault (${activeCfg.maskedApiKey}) — leave blank to keep` : 'API Key (optional for Ollama)'}
          />
          <select className="field" value={storageMode} onChange={(e) => setStorageMode(e.target.value as any)}>
            <option value="os_vault">OS Credential Store (Windows DPAPI / macOS Keychain / Linux Secret Service)</option>
            <option value="session_only">Session-Only In-Memory (cleared on restart; never persisted)</option>
          </select>
          <label className="row muted">
            <input type="checkbox" checked={allowLogs} onChange={(e) => setAllowLogs(e.target.checked)} />
            Allow sending secret-masked error logs to AI provider
          </label>
          <select className="field" value={storageMode} onChange={(e) => setStorageMode(e.target.value as any)}>
            <option value="os_vault">OS Credential Store (Windows DPAPI / macOS Keychain / Linux Secret Service)</option>
            <option value="session_only">Session-Only In-Memory (cleared on restart; never persisted)</option>
          </select>
          <label className="row muted">
            <input type="checkbox" checked={allowCodeSnippets} onChange={(e) => setAllowCodeSnippets(e.target.checked)} />
            Allow sending minimal failing excerpts (never full repo)
          </label>
          <div className="row">
            <button className="btn btn-primary" disabled={busy}>Save to OS Vault</button>
            <button className="btn" type="button" disabled={busy} onClick={testConn}>
              <PlugZap size={14} /> Test Connection
            </button>
          </div>
        </form>

        <div className="card">
          <h2>MCP Stdio Server Configuration</h2>
          <p className="muted" style={{ margin: 0 }}>
            Routes 100% through the shared VibeCI application service layer with rate limiting, strict stderr logging, and zero auto-deployment.
          </p>
          <div className="log-box">{mcpSnippet}</div>
          <div className="muted" style={{ fontSize: 12 }}>
            <strong>Read-only:</strong> <code className="mono">inspect_project, get_project_analysis, get_pipeline_status, get_error_report, inspect_application_health, get_preview_status, get_deployment_history, get_deployment_diff</code><br />
            <strong>Action (approval-gated):</strong> <code className="mono">request_build, request_test, propose_code_fix, request_fix_review, request_deployment_review</code>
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
        <h2>Code Change Inspection &amp; Fix Proposals</h2>
        {fixes.length === 0 ? (
          <p className="muted">No fix proposals pending. Proposed patches appear here with full search/replace preview, conflict detection, and safe backup/revert.</p>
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
                {f.status === 'approved_applied' && f.backupPath && (
                  <button className="btn" disabled={busy} onClick={() => revertFix(f.id)}>
                    <RotateCcw size={14} /> Revert Patch
                  </button>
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
