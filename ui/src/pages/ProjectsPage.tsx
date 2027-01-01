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
      onNotify(`Connected "${res.project.name}" and inspected its files (read-only).`, 'ok');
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
      onNotify(`Cloned "${res.project.name}" locally with Git hooks disabled.`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const reanalyse = async (id: string) => {
    setBusy(true);
    try {
      await apiRequest(`/api/projects/${id}/analyse`, { method: 'POST', body: '{}' });
      await onRefresh();
      onNotify('Project scan updated.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (id: string, name: string) => {
    if (!window.confirm(`Disconnect "${name}" from VibeCI? Your files on disk stay untouched.`)) return;
    await apiRequest(`/api/projects/${id}`, { method: 'DELETE' });
    await onRefresh();
    onNotify(`Disconnected "${name}".`, 'ok');
  };

  const analysis = activeProject?.analysis;

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Projects</h1>
          <p>Connect a folder on your computer or a GitHub repository. Scanning is read-only and never runs scripts automatically.</p>
        </div>
      </div>

      <div className="grid-2">
        <form className="card" onSubmit={connectLocal}>
          <h2><FolderGit2 size={16} /> Connect local folder</h2>
          <input
            className="input"
            placeholder="Folder path (e.g. C:\Users\you\Desktop\my-app)"
            value={localPath}
            onChange={(e) => setLocalPath(e.target.value)}
            required
          />
          <input
            className="input"
            placeholder="Project name (optional)"
            value={localName}
            onChange={(e) => setLocalName(e.target.value)}
          />
          <details>
            <summary className="details-summary">Monorepo subfolders (optional)</summary>
            <div className="row" style={{ marginTop: 8 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="Frontend folder (e.g. storefront)"
                value={frontendSubdir}
                onChange={(e) => setFrontendSubdir(e.target.value)}
              />
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="Backend folder (e.g. server)"
                value={backendSubdir}
                onChange={(e) => setBackendSubdir(e.target.value)}
              />
            </div>
          </details>
          <div>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Connect folder
            </button>
          </div>
        </form>

        <form className="card" onSubmit={connectGithub}>
          <h2><Github size={16} /> Clone GitHub repository</h2>
          <input
            className="input"
            placeholder="https://github.com/owner/repository"
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            required
          />
          <input
            className="input"
            placeholder="Branch (optional)"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
          />
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            Cloned into your local VibeCI workspace with repository hooks disabled.
          </p>
          <div>
            <button type="submit" className="btn" disabled={busy}>
              Clone repository
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Connected projects ({projects.length})</h2>
        {projects.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>No projects connected yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Source</th>
                <th>Detected stack</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id} style={{ background: p.id === activeProject?.id ? 'var(--surface-subtle)' : undefined }}>
                  <td>
                    <strong style={{ cursor: 'pointer' }} onClick={() => onSelectProject(p.id)}>
                      {p.name}
                    </strong>
                    <div className="mono muted">{p.localPath}</div>
                  </td>
                  <td>
                    {statusPill(p.sourceType)}
                    <div className="mono muted" style={{ marginTop: 4 }}>
                      {p.isGitRepo ? `${p.gitBranch} @ ${p.gitCommit}` : 'Local folder'}
                    </div>
                  </td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      {(p.analysis?.frameworks ?? []).slice(0, 4).map((f: string) => (
                        <span key={f} className="pill pill-neutral">{f}</span>
                      ))}
                      {(p.analysis?.databases ?? []).map((d: string) => (
                        <span key={d} className="pill pill-info">{d}</span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      <button type="button" className="btn btn-sm" onClick={() => onSelectProject(p.id)}>
                        {p.id === activeProject?.id ? 'Active' : 'Select'}
                      </button>
                      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => reanalyse(p.id)}>
                        <RefreshCw size={13} /> Rescan
                      </button>
                      <button type="button" className="btn btn-sm" aria-label={`Disconnect ${p.name}`} onClick={() => disconnect(p.id, p.name)}>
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
          <h2>What VibeCI found in {activeProject.name}</h2>
          <p style={{ margin: 0 }}>{analysis.architectureSummary}</p>
          <div className="row" style={{ gap: 6 }}>
            {(analysis.frameworkSupport ?? []).map((fw: any) => (
              <span key={fw.name} className={`pill ${fw.supportLevel === 'first_class' ? 'pill-ok' : 'pill-warn'}`} title={fw.note}>
                {fw.name} ({fw.supportLevel === 'first_class' ? 'supported' : 'detected only'})
              </span>
            ))}
            {(analysis.databaseIsolationSupport ?? []).map((db: any) => (
              <span key={db.database} className={`pill ${db.ready ? 'pill-ok' : 'pill-warn'}`} title={db.note}>
                {db.database}: {db.ready ? 'isolated test DB ready' : 'needs test DB setup'}
              </span>
            ))}
          </div>

          <div className="grid-2" style={{ marginTop: 4 }}>
            <div>
              <h3>Commands VibeCI can run</h3>
              {analysis.detectedCommands.length === 0 ? (
                <p className="muted">No build, test, or start scripts detected.</p>
              ) : (
                <div className="list-rows" style={{ marginTop: 6 }}>
                  {analysis.detectedCommands.map((c: any) => (
                    <div key={c.id} className="list-row">
                      <div>
                        <div style={{ fontWeight: 550 }}>{c.label}</div>
                        <code className="mono muted">{c.command} {c.args.join(' ')}</code>
                      </div>
                      <span className="pill pill-neutral">{c.stageType}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <h3>API routes ({analysis.apiRoutes.length}) &amp; env names ({analysis.envReferences.length})</h3>
              <div className="row" style={{ marginTop: 8, gap: 6 }}>
                {analysis.apiRoutes.slice(0, 12).map((r: any, idx: number) => (
                  <span key={idx} className="pill pill-neutral mono">{r.method} {r.path}</span>
                ))}
              </div>
              {analysis.envReferences.length > 0 && (
                <div className="muted mono" style={{ marginTop: 10 }}>
                  Env variable names: {analysis.envReferences.join(', ')}
                </div>
              )}
              {analysis.missingConfigurations.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <strong style={{ fontSize: 13 }}>Suggestions</strong>
                  {analysis.missingConfigurations.map((mc: any, idx: number) => (
                    <div key={idx} className="muted" style={{ marginTop: 6, fontSize: 13 }}>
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
