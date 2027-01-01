import React, { useState } from 'react';
import { FolderGit2, Github, RefreshCw, Trash2 } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function ProjectsPage({
  projects,
  activeProject,
  onSelectProject,
  onRefresh,
  onNotify,
}: {
  projects: any[];
  activeProject: any;
  onSelectProject: (id: string) => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [localPath, setLocalPath] = useState('');
  const [localName, setLocalName] = useState('');
  const [frontendSubdir, setFrontendSubdir] = useState('');
  const [backendSubdir, setBackendSubdir] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [branch, setBranch] = useState('');
  const [busy, setBusy] = useState(false);

  const connectLocal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!localPath.trim()) return;
    setBusy(true);
    try {
      const res = await apiRequest('/api/projects/connect-local', {
        method: 'POST',
        body: JSON.stringify({
          localPath,
          name: localName || undefined,
          frontendSubdir: frontendSubdir || undefined,
          backendSubdir: backendSubdir || undefined,
        }),
      });
      await onRefresh();
      onSelectProject(res.project.id);
      setLocalPath('');
      setLocalName('');
      onNotify(`Connected & analysed "${res.project.name}" (read-only).`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const connectGithub = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoUrl.trim()) return;
    setBusy(true);
    try {
      const res = await apiRequest('/api/projects/connect-github', {
        method: 'POST',
        body: JSON.stringify({ repoUrl, branch: branch || undefined }),
      });
      await onRefresh();
      onSelectProject(res.project.id);
      setRepoUrl('');
      setBranch('');
      onNotify(`Cloned & analysed "${res.project.name}" locally (Git hooks disabled).`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const reanalyse = async (id: string) => {
    setBusy(true);
    try {
      await apiRequest(`/api/projects/${id}/analyse`, { method: 'POST' });
      await onRefresh();
      onNotify('Read-only project analysis updated.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (id: string, name: string) => {
    if (!window.confirm(`Disconnect "${name}" from VibeCI? Your project files on disk will NOT be deleted.`)) return;
    await apiRequest(`/api/projects/${id}`, { method: 'DELETE' });
    await onRefresh();
    onNotify(`Disconnected "${name}".`, 'ok');
  };

  const analysis = activeProject?.analysis;

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Projects &amp; Intelligent Analysis</h1>
          <p>Connect a local folder or GitHub repository. Initial inspection is 100% read-only and never auto-runs scripts.</p>
        </div>
      </div>

      <div className="grid-2">
        <form className="card" onSubmit={connectLocal}>
          <h2><FolderGit2 size={16} /> Connect Local Project Folder</h2>
          <input
            className="input"
            placeholder="Absolute folder path (e.g. C:\Projects\my-vibe-app)"
            value={localPath}
            onChange={(e) => setLocalPath(e.target.value)}
            required
          />
          <input
            className="input"
            placeholder="Display name (optional)"
            value={localName}
            onChange={(e) => setLocalName(e.target.value)}
          />
          <div className="row">
            <input
              className="input"
              style={{ flex: 1 }}
              placeholder="Frontend subdir (optional, monorepo)"
              value={frontendSubdir}
              onChange={(e) => setFrontendSubdir(e.target.value)}
            />
            <input
              className="input"
              style={{ flex: 1 }}
              placeholder="Backend subdir (optional, monorepo)"
              value={backendSubdir}
              onChange={(e) => setBackendSubdir(e.target.value)}
            />
          </div>
          <button className="btn btn-primary" disabled={busy}>
            Connect &amp; Inspect Folder
          </button>
        </form>

        <form className="card" onSubmit={connectGithub}>
          <h2><Github size={16} /> Connect GitHub Repository</h2>
          <input
            className="input"
            placeholder="https://github.com/owner/repository"
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            required
          />
          <input
            className="input"
            placeholder="Branch name (optional, defaults to repo default)"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
          />
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            Clones locally using Git with repository hooks disabled. Source code is never uploaded to external services.
          </p>
          <button className="btn btn-primary" disabled={busy}>
            Clone &amp; Inspect Repository
          </button>
        </form>
      </div>

      <div className="card">
        <h2>Connected Projects ({projects.length})</h2>
        {projects.length === 0 ? (
          <p className="muted">No projects connected yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Source / Git</th>
                <th>Stack</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id} style={{ background: p.id === activeProject?.id ? 'rgba(99,102,241,0.08)' : undefined }}>
                  <td>
                    <strong style={{ cursor: 'pointer' }} onClick={() => onSelectProject(p.id)}>
                      {p.name}
                    </strong>
                    <div className="mono muted">{p.localPath}</div>
                  </td>
                  <td>
                    {statusPill(p.sourceType)}
                    <div className="mono muted">{p.isGitRepo ? `${p.gitBranch} @ ${p.gitCommit}` : 'Non-Git folder'}</div>
                  </td>
                  <td>
                    <div className="row">
                      {(p.analysis?.frameworks ?? []).slice(0, 4).map((f: string) => (
                        <span key={f} className="pill pill-info">{f}</span>
                      ))}
                      {(p.analysis?.databases ?? []).map((d: string) => (
                        <span key={d} className="pill pill-neutral">{d}</span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <div className="row">
                      <button className="btn" onClick={() => onSelectProject(p.id)}>Select</button>
                      <button className="btn" disabled={busy} onClick={() => reanalyse(p.id)}>
                        <RefreshCw size={13} /> Re-analyse
                      </button>
                      <button className="btn" onClick={() => disconnect(p.id, p.name)}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {activeProject && analysis && (
        <div className="card">
          <h2>Architecture Inspection — {activeProject.name}</h2>
          <p style={{ margin: 0 }}>{analysis.architectureSummary}</p>
          <div className="row">
            {(analysis.frameworkSupport ?? []).map((fw: any) => (
              <span key={fw.name} className={`pill ${fw.supportLevel === 'first_class' ? 'pill-ok' : 'pill-warn'}`} title={fw.note}>
                {fw.name} · {fw.supportLevel === 'first_class' ? 'First-Class Supported' : 'Detected Only'}
              </span>
            ))}
            {(analysis.databaseIsolationSupport ?? []).map((db: any) => (
              <span key={db.database} className={`pill ${db.ready ? 'pill-ok' : 'pill-warn'}`} title={db.note}>
                DB: {db.database} ({db.ready ? 'Isolated Ready' : 'Not Configured / External'})
              </span>
            ))}
          </div>
          <div className="grid-2">
            <div>
              <h3>Detected Pipeline Commands</h3>
              {analysis.detectedCommands.length === 0 ? (
                <p className="muted">No build/test/start commands detected.</p>
              ) : (
                analysis.detectedCommands.map((c: any) => (
                  <div key={c.id} className="row" style={{ marginTop: 6 }}>
                    <span className="pill pill-info">{c.stageType}</span>
                    <strong>{c.label}</strong>
                    <code className="mono muted">{c.command} {c.args.join(' ')}</code>
                  </div>
                ))
              )}
            </div>
            <div>
              <h3>Detected API Routes ({analysis.apiRoutes.length}) &amp; Env Vars ({analysis.envReferences.length})</h3>
              <div className="row" style={{ marginTop: 6 }}>
                {analysis.apiRoutes.slice(0, 10).map((r: any, idx: number) => (
                  <span key={idx} className="pill pill-neutral mono">{r.method} {r.path}</span>
                ))}
              </div>
              {analysis.envReferences.length > 0 && (
                <div className="muted mono" style={{ marginTop: 8 }}>
                  Env refs (names only): {analysis.envReferences.join(', ')}
                </div>
              )}
              {analysis.missingConfigurations.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <strong style={{ fontSize: 13 }}>Recommendations:</strong>
                  {analysis.missingConfigurations.map((mc: any, idx: number) => (
                    <div key={idx} className="muted" style={{ marginTop: 4 }}>
                      {statusPill(mc.severity)} <strong>{mc.item}:</strong> {mc.recommendation}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
