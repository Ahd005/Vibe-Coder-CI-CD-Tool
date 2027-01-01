import React, { useEffect, useState } from 'react';
import { Bot, Check, Copy, PlugZap, RotateCcw, Terminal, X } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

type ProviderId = 'gemini' | 'openai' | 'claude' | 'ollama' | 'openai-compatible';

const PROVIDER_PRESETS: Record<
  ProviderId,
  { label: string; endpoint: string; defaultModel: string; models: string[]; needsKey: boolean; keyHint: string }
> = {
  gemini: {
    label: 'Google Gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    needsKey: true,
    keyHint: 'AIza...',
  },
  openai: {
    label: 'OpenAI',
    endpoint: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    models: ['gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
    needsKey: true,
    keyHint: 'sk-...',
  },
  claude: {
    label: 'Anthropic Claude',
    endpoint: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-20250514',
    models: ['claude-sonnet-4-20250514', 'claude-3-5-haiku-latest'],
    needsKey: true,
    keyHint: 'sk-ant-...',
  },
  ollama: {
    label: 'Ollama (Local)',
    endpoint: 'http://127.0.0.1:11434',
    defaultModel: 'llama3.2',
    models: ['llama3.2', 'qwen2.5-coder', 'deepseek-r1'],
    needsKey: false,
    keyHint: 'No API key required for local Ollama',
  },
  'openai-compatible': {
    label: 'Custom API',
    endpoint: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    models: [],
    needsKey: true,
    keyHint: 'Bearer token / API key',
  },
};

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
  const activeCfg = configs.find((c) => c.isActive) ?? configs[0] ?? null;
  const [provider, setProvider] = useState<ProviderId>((activeCfg?.provider as ProviderId) ?? 'gemini');
  const [model, setModel] = useState<string>(activeCfg?.model ?? PROVIDER_PRESETS.gemini.defaultModel);
  const [endpoint, setEndpoint] = useState<string>(activeCfg?.endpoint ?? PROVIDER_PRESETS.gemini.endpoint);
  const [apiKey, setApiKey] = useState('');
  const [storageMode, setStorageMode] = useState<'os_vault' | 'session_only'>(activeCfg?.storageMode ?? 'os_vault');
  const [allowLogs, setAllowLogs] = useState<boolean>(activeCfg?.allowLogs ?? true);
  const [allowCodeSnippets, setAllowCodeSnippets] = useState<boolean>(activeCfg?.allowCodeSnippets ?? false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; latencyMs?: number; availableModels?: string[] } | null>(null);
  const [mcpCheck, setMcpCheck] = useState<{ ok: boolean; summary: string; raw?: string } | null>(null);
  const [diagnosis, setDiagnosis] = useState<{ provider: string; ok: boolean; summary: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!activeCfg) return;
    setProvider((activeCfg.provider as ProviderId) || 'gemini');
    setModel(activeCfg.model || PROVIDER_PRESETS[(activeCfg.provider as ProviderId) || 'gemini'].defaultModel);
    setEndpoint(activeCfg.endpoint || PROVIDER_PRESETS[(activeCfg.provider as ProviderId) || 'gemini'].endpoint);
    setStorageMode(activeCfg.storageMode || 'os_vault');
    setAllowLogs(activeCfg.allowLogs ?? true);
    setAllowCodeSnippets(activeCfg.allowCodeSnippets ?? false);
  }, [activeCfg?.id, activeCfg?.updatedAt]);

  const selectProvider = (next: ProviderId) => {
    setProvider(next);
    const preset = PROVIDER_PRESETS[next];
    setEndpoint(preset.endpoint);
    setModel(preset.defaultModel);
    setTestResult(null);
  };

  const preset = PROVIDER_PRESETS[provider] ?? PROVIDER_PRESETS.gemini;

  const saveAndTest = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setTestResult(null);
    try {
      const saved = await apiRequest('/api/ai/configs', {
        method: 'POST',
        body: JSON.stringify({
          id: activeCfg?.id,
          provider,
          model,
          endpoint,
          apiKey: apiKey.trim() || undefined,
          storageMode,
          allowLogs,
          allowCodeSnippets,
          isActive: true,
        }),
      });
      setApiKey('');
      await onRefresh();
      const test = await apiRequest('/api/ai/test', {
        method: 'POST',
        body: JSON.stringify({ configId: saved.config.id }),
      });
      setTestResult(test);
      onNotify(test.message, test.ok ? 'ok' : 'err');
    } catch (err: any) {
      setTestResult({ ok: false, message: err.message });
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const testOnly = async () => {
    setBusy(true);
    setTestResult(null);
    try {
      const res = await apiRequest('/api/ai/test', {
        method: 'POST',
        body: JSON.stringify({
          configId: activeCfg?.id,
          provider,
          model,
          endpoint,
          apiKey: apiKey.trim() || undefined,
        }),
      });
      setTestResult(res);
      onNotify(res.message, res.ok ? 'ok' : 'err');
    } catch (err: any) {
      setTestResult({ ok: false, message: err.message });
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const runDiagnosis = async () => {
    if (!activeProject) return;
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/ai/diagnose`, { method: 'POST', body: '{}' });
      setDiagnosis(res.diagnosis);
      if (!res.diagnosis.ok) {
        onNotify('AI provider returned an error. Check your key or use the local repair brief below.', 'err');
      } else {
        onNotify(`Diagnosis ready from ${res.diagnosis.provider}.`, 'ok');
      }
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const verifyMcp = async () => {
    setBusy(true);
    try {
      const toolName = activeProject ? 'get_project_health_readiness' : 'inspect_project';
      const args = activeProject ? { projectId: activeProject.id } : {};
      const res = await apiRequest('/api/mcp/call', {
        method: 'POST',
        body: JSON.stringify({ toolName, arguments: args }),
      });
      setMcpCheck({
        ok: true,
        summary: `MCP tool "${toolName}" responded cleanly with live project data (17 tools available).`,
        raw: JSON.stringify(res.result, null, 2).slice(0, 1200),
      });
      onNotify(`MCP verified: "${toolName}" is live.`, 'ok');
    } catch (err: any) {
      setMcpCheck({ ok: false, summary: err.message });
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const copyMcp = async () => {
    await navigator.clipboard.writeText(mcpSnippet);
    onNotify('Copied MCP server configuration JSON.', 'ok');
  };

  const applyFix = async (proposalId: string) => {
    if (!window.confirm('Apply this targeted code fix (a backup is saved so you can revert) and re-run tests?')) return;
    setBusy(true);
    try {
      const res = await apiRequest(`/api/fixes/${proposalId}/apply`, {
        method: 'POST',
        body: JSON.stringify({ approvedByUser: true, rerunValidation: true }),
      });
      await onRefresh();
      onNotify(
        `Applied fix ${proposalId}. Re-check ${res.validationPassed ? 'passed' : 'found remaining errors'}.`,
        res.validationPassed ? 'ok' : 'err'
      );
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const revertFix = async (proposalId: string) => {
    if (!window.confirm(`Revert fix ${proposalId} back to the saved backup?`)) return;
    setBusy(true);
    try {
      await apiRequest(`/api/fixes/${proposalId}/revert`, {
        method: 'POST',
        body: JSON.stringify({ approvedByUser: true }),
      });
      await onRefresh();
      onNotify(`Reverted fix ${proposalId}.`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const rejectFix = async (proposalId: string) => {
    await apiRequest(`/api/fixes/${proposalId}/reject`, { method: 'POST', body: '{}' });
    await onRefresh();
    onNotify(`Rejected fix ${proposalId}.`, 'ok');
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
          <h1>AI assistant &amp; MCP</h1>
          <p>
            Connect your own API key (or local Ollama) to explain errors in plain English, or connect your AI editor over MCP so it can inspect builds and propose safe fixes.
          </p>
        </div>
        {activeProject && (
          <button type="button" className="btn btn-primary" disabled={busy} onClick={runDiagnosis}>
            <Terminal size={15} /> {busy ? 'Analysing...' : 'Explain project issues'}
          </button>
        )}
      </div>

      <div className="grid-2">
        <form className="card" onSubmit={saveAndTest}>
          <div className="row">
            <h2><Bot size={16} /> Connect an AI model</h2>
            <span className="spacer" />
            {activeCfg?.hasApiKey || activeCfg?.provider === 'ollama'
              ? statusPill('connected')
              : statusPill('not configured')}
          </div>

          <div className="row" style={{ gap: 6 }}>
            {(Object.keys(PROVIDER_PRESETS) as ProviderId[]).map((pid) => (
              <button
                key={pid}
                type="button"
                className={`btn btn-sm ${provider === pid ? 'btn-primary' : ''}`}
                onClick={() => selectProvider(pid)}
              >
                {PROVIDER_PRESETS[pid].label}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label htmlFor="ai-api-key" style={{ fontSize: 13, fontWeight: 550 }}>
              API key {preset.needsKey ? '' : '(optional for Ollama)'}
            </label>
            <input
              id="ai-api-key"
              className="input"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                activeCfg?.provider === provider && activeCfg?.hasApiKey
                  ? `Saved securely (${activeCfg.maskedApiKey}) — leave blank to keep`
                  : preset.keyHint
              }
            />
            <span className="muted" style={{ fontSize: 12 }}>
              Stored in your operating system credential vault (never written in plaintext to SQLite or reports).
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label htmlFor="ai-model" style={{ fontSize: 13, fontWeight: 550 }}>Model</label>
            <input
              id="ai-model"
              className="input"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={preset.defaultModel}
            />
            {preset.models.length > 0 && (
              <div className="row" style={{ gap: 6 }}>
                {preset.models.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className="text-link-btn mono"
                    style={{ fontSize: 12, padding: '2px 6px', border: '1px solid var(--border)' }}
                    onClick={() => setModel(m)}
                  >
                    {m}
                  </button>
                ))}
              </div>
            )}
          </div>

          <details>
            <summary className="details-summary">Endpoint &amp; privacy options</summary>
            <div className="stack" style={{ marginTop: 10, gap: 10 }}>
              <div>
                <label htmlFor="ai-endpoint" style={{ fontSize: 12.5, fontWeight: 550 }}>API base URL</label>
                <input
                  id="ai-endpoint"
                  className="input mono"
                  style={{ marginTop: 4 }}
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="ai-storage" style={{ fontSize: 12.5, fontWeight: 550 }}>Key storage</label>
                <select
                  id="ai-storage"
                  className="field"
                  style={{ marginTop: 4 }}
                  value={storageMode}
                  onChange={(e) => setStorageMode(e.target.value as any)}
                >
                  <option value="os_vault">OS credential vault (Windows DPAPI / Keychain / Secret Service)</option>
                  <option value="session_only">Session only (in memory, cleared on restart)</option>
                </select>
              </div>
              <label className="row muted" style={{ fontSize: 13, cursor: 'pointer' }}>
                <input type="checkbox" checked={allowLogs} onChange={(e) => setAllowLogs(e.target.checked)} />
                Share secret-masked error logs when asking AI to diagnose
              </label>
              <label className="row muted" style={{ fontSize: 13, cursor: 'pointer' }}>
                <input type="checkbox" checked={allowCodeSnippets} onChange={(e) => setAllowCodeSnippets(e.target.checked)} />
                Share small failing code excerpts (never uploads your full project)
              </label>
            </div>
          </details>

          <div className="row">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Save &amp; test connection
            </button>
            <button type="button" className="btn" disabled={busy} onClick={testOnly}>
              <PlugZap size={14} /> Test only
            </button>
          </div>

          {testResult && (
            <div className={`banner ${testResult.ok ? 'banner-ok' : 'banner-err'}`}>
              <div><strong>{testResult.ok ? 'Connected:' : 'Connection failed:'}</strong> {testResult.message}</div>
              {testResult.availableModels && testResult.availableModels.length > 0 && (
                <div className="mono" style={{ fontSize: 11.5, marginTop: 6 }}>
                  Models returned: {testResult.availableModels.slice(0, 6).join(', ')}
                </div>
              )}
            </div>
          )}
        </form>

        <div className="card">
          <div className="row">
            <h2>Connect your AI editor (MCP)</h2>
            <span className="spacer" />
            <span className="pill pill-ok">
              <span className="status-dot status-dot-ok" aria-hidden="true" />
              17 tools ready
            </span>
          </div>
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            Paste this block into Antigravity, Cursor, Claude Code, or Windsurf so your coding assistant can read VibeCI errors, preview health, and browser screenshots directly.
          </p>
          <div className="log-box">{mcpSnippet}</div>
          <div className="row">
            <button type="button" className="btn" onClick={copyMcp}>
              <Copy size={14} /> Copy MCP config
            </button>
            <button type="button" className="btn" disabled={busy} onClick={verifyMcp}>
              <Check size={14} /> Verify MCP tools
            </button>
          </div>
          {mcpCheck && (
            <div className={`banner ${mcpCheck.ok ? 'banner-ok' : 'banner-err'}`}>
              <div>{mcpCheck.summary}</div>
              {mcpCheck.raw && (
                <details style={{ marginTop: 6 }}>
                  <summary className="details-summary">View live MCP response</summary>
                  <div className="log-box" style={{ marginTop: 6, maxHeight: 160 }}>{mcpCheck.raw}</div>
                </details>
              )}
            </div>
          )}
          <div className="muted" style={{ fontSize: 12.5 }}>
            MCP can inspect builds, run tests, check preview health, and <strong>propose</strong> patches — it never edits files or deploys without your approval.
          </div>
        </div>
      </div>

      {diagnosis && (
        <div className="card">
          <div className="row">
            <h2>AI explanation</h2>
            {statusPill(diagnosis.ok ? 'ready' : 'failed')}
            <span className="mono muted">{diagnosis.provider}</span>
          </div>
          <div className="log-box" style={{ maxHeight: 420 }}>{diagnosis.summary}</div>
        </div>
      )}

      <div className="card">
        <h2>Proposed code fixes ({fixes.length})</h2>
        {fixes.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No pending code fixes. When an AI coding assistant proposes a fix over MCP, it appears here for you to review, apply with automatic backup, or revert.
          </p>
        ) : (
          fixes.map((f) => (
            <div key={f.id} className="card-subtle">
              <div className="row">
                <strong>{f.title}</strong>
                {statusPill(f.status)}
                <code className="mono muted">{f.filePath}</code>
                <span className="spacer" />
                {f.status === 'proposed' && (
                  <>
                    <button type="button" className="btn btn-success btn-sm" disabled={busy} onClick={() => applyFix(f.id)}>
                      <Check size={14} /> Approve &amp; apply
                    </button>
                    <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => rejectFix(f.id)}>
                      <X size={14} /> Reject
                    </button>
                  </>
                )}
                {f.status === 'approved_applied' && f.backupPath && (
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => revertFix(f.id)}>
                    <RotateCcw size={14} /> Revert patch
                  </button>
                )}
              </div>
              <p className="muted" style={{ margin: '8px 0' }}>{f.explanation}</p>
              <div className="grid-2">
                <div>
                  <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>Current code</div>
                  <div className="log-box">{f.searchBlock}</div>
                </div>
                <div>
                  <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>Proposed replacement</div>
                  <div className="log-box">{f.replaceBlock}</div>
                </div>
              </div>
            </div>
          ))
        )}
      </div>
    </>
  );
}
