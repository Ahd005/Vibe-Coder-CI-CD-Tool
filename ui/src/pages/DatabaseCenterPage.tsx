import React, { useEffect, useState } from 'react';
import { Database, ShieldCheck } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function DatabaseCenterPage({
  activeProject,
  onNotify,
}: {
  activeProject: any;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [data, setData] = useState<any>(null);
  const [engineInput, setEngineInput] = useState('postgresql');
  const [urlInput, setUrlInput] = useState('');
  const [confirmDisposable, setConfirmDisposable] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    if (!activeProject?.id) return;
    const res = await apiRequest(`/api/projects/${activeProject.id}/databases`);
    setData(res);
  };

  useEffect(() => {
    void load();
  }, [activeProject?.id]);

  if (!activeProject) {
    return <div className="card">Select a project to inspect and configure isolated test databases.</div>;
  }

  const saveDbUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    setBusy(true);
    try {
      await apiRequest(`/api/projects/${activeProject.id}/databases/configure`, {
        method: 'POST',
        body: JSON.stringify({
          engine: engineInput,
          testDatabaseUrl: urlInput.trim(),
          disposableTestDbConfirmed: confirmDisposable,
        }),
      });
      setUrlInput('');
      await load();
      onNotify(
        confirmDisposable
          ? `Saved local test URL for ${engineInput} (developer-confirmed disposable; not container-verified).`
          : `Saved local connection URL for ${engineInput} (status: connection_configured — isolation not yet verified).`,
        'ok'
      );
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const sessions = data?.sessions ?? [];

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Database center</h1>
          <p>
            Honest per-database lifecycle tracking: Detected → Connection configured → Isolation verified → Provisioned → Read/write tested. SQLite uses disposable temp files; PostgreSQL, MySQL, MongoDB, and Redis require Docker disposable containers for verified isolation.
          </p>
        </div>
      </div>

      <div className="card">
        <div className="row">
          <h2><Database size={16} /> Detected database sessions ({sessions.length})</h2>
          <span className="spacer" />
          {data?.isolation && statusPill(data.isolation.status)}
        </div>

        {sessions.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No database detected in {activeProject.name}. Database isolation is Not Applicable.
          </p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Database</th>
                <th>Env variable</th>
                <th>Lifecycle status</th>
                <th>Isolation verified</th>
                <th>Target / Host</th>
                <th>Evidence</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s: any) => (
                <tr key={s.id}>
                  <td><strong>{s.displayName}</strong></td>
                  <td className="mono">{s.envVarName}</td>
                  <td>{statusPill(s.status)}</td>
                  <td>{s.isolationVerified ? statusPill('isolation_verified') : statusPill('warning')}</td>
                  <td className="mono muted">{s.hostLabel || 'unconfigured'}</td>
                  <td className="muted">{s.isolationEvidence || s.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <form className="card" onSubmit={saveDbUrl}>
        <h2><ShieldCheck size={16} /> Configure dedicated local test database</h2>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Only loopback/local test URLs (127.0.0.1 or localhost) are accepted and stored in your OS credential store. Without Docker disposable containers, a local URL is marked <code>connection_configured</code> (not container-verified).
        </p>
        <div className="row">
          <select className="field" style={{ width: 190 }} value={engineInput} onChange={(e) => setEngineInput(e.target.value)}>
            <option value="postgresql">PostgreSQL</option>
            <option value="mysql">MySQL</option>
            <option value="mariadb">MariaDB</option>
            <option value="mongodb">MongoDB</option>
            <option value="redis">Redis</option>
            <option value="mssql">Microsoft SQL Server</option>
          </select>
          <input
            className="input mono"
            style={{ flex: 1, minWidth: 260 }}
            type="password"
            placeholder="e.g. postgres://test:test@127.0.0.1:5432/app_preview_test"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            required
          />
          <button type="submit" className="btn btn-primary" disabled={busy}>Save to vault</button>
        </div>
        <label className="row" style={{ fontSize: 13, gap: 8, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={confirmDisposable}
            onChange={(e) => setConfirmDisposable(e.target.checked)}
          />
          <span>I confirm this loopback database is a disposable test database (not my primary dev or production database).</span>
        </label>
      </form>
    </>
  );
}
