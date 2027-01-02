import React, { useEffect, useState } from 'react';
import { Cpu, Layers, Network, Save } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

const DOMAINS = ['generic', 'ecommerce', 'crm', 'booking', 'education', 'inventory', 'erp', 'saas', 'healthcare', 'finance', 'logistics'];
const ARCHITECTURES = [
  'static_website',
  'frontend_spa',
  'fullstack_monolith',
  'backend_api',
  'graphql_api',
  'microservices',
  'background_worker',
  'scheduled_job',
  'cli',
  'library',
  'desktop',
  'mobile',
  'unknown',
];

export function ArchitecturePage({
  activeProject,
  uiMode,
  onNotify,
  onRefresh,
}: {
  activeProject: any;
  uiMode: 'beginner' | 'developer';
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
  onRefresh: () => Promise<void>;
}) {
  const [profile, setProfile] = useState<any>(null);
  const [adapters, setAdapters] = useState<any[]>([]);
  const [toolchains, setToolchains] = useState<any[]>([]);
  const [domain, setDomain] = useState('generic');
  const [arch, setArch] = useState('unknown');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const sys = await apiRequest('/api/system/adapters');
    setAdapters(sys.adapters ?? []);
    setToolchains(sys.toolchains ?? []);
    if (activeProject?.id) {
      const pRes = await apiRequest(`/api/projects/${activeProject.id}/profile`);
      setProfile(pRes.profile);
      if (pRes.profile) {
        setDomain(pRes.profile.businessDomain?.primary ?? 'generic');
        setArch(pRes.profile.architecture?.primary ?? 'unknown');
      }
    }
  };

  useEffect(() => {
    void load();
  }, [activeProject?.id]);

  const saveProfile = async () => {
    if (!activeProject?.id) return;
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/profile`, {
        method: 'PUT',
        body: JSON.stringify({
          businessDomain: { primary: domain },
          architecture: { primary: arch },
        }),
      });
      setProfile(res.profile);
      await onRefresh();
      onNotify('Application profile updated.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  if (!activeProject) {
    return <div className="card">Select a project to view its ApplicationProfile, topology, and adapter support.</div>;
  }

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Application architecture</h1>
          <p>
            VibeCI separates business domain, application architecture, and technology stack so pipelines adapt to any project type.
          </p>
        </div>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={saveProfile}>
          <Save size={14} /> Save profile overrides
        </button>
      </div>

      {profile && (
        <>
          <div className="grid-2">
            <div className="card">
              <h2><Layers size={16} /> Classification</h2>
              <div className="stack" style={{ gap: 10 }}>
                <div>
                  <label htmlFor="arch-select" style={{ fontSize: 12.5, fontWeight: 550 }}>Application architecture</label>
                  <select id="arch-select" className="field" style={{ marginTop: 4 }} value={arch} onChange={(e) => setArch(e.target.value)}>
                    {ARCHITECTURES.map((a) => (
                      <option key={a} value={a}>{a.replace(/_/g, ' ')}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="domain-select" style={{ fontSize: 12.5, fontWeight: 550 }}>Business domain (optional)</label>
                  <select id="domain-select" className="field" style={{ marginTop: 4 }} value={domain} onChange={(e) => setDomain(e.target.value)}>
                    {DOMAINS.map((d) => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    Domain is optional and only suggests reusable domain workflow packs.
                  </div>
                </div>
                {profile.businessDomain?.evidence?.length > 0 && (
                  <div className="card-subtle" style={{ fontSize: 12.5 }}>
                    <strong>Detected domain signals:</strong> {profile.businessDomain.evidence.join(' | ')}
                  </div>
                )}
              </div>
            </div>

            <div className="card">
              <h2><Network size={16} /> Component topology</h2>
              {profile.topology?.length > 0 ? (
                <div className="list-rows">
                  {profile.topology.map((edge: any, idx: number) => (
                    <div key={idx} className="list-row">
                      <span className="mono">{edge.from} -&gt; {edge.to}</span>
                      <span className="pill pill-neutral">{edge.relationship.replace(/_/g, ' ')}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted" style={{ margin: 0 }}>
                  Single-component topology ({profile.components?.length ?? 0} component detected).
                </p>
              )}
              {uiMode === 'developer' && (
                <div className="muted mono" style={{ fontSize: 12 }}>
                  OpenAPI specs: {profile.apiSpecs?.openApiFiles?.length ?? 0} | GraphQL schemas: {profile.apiSpecs?.graphqlFiles?.length ?? 0} | Routes: {profile.apiSpecs?.detectedRoutesCount ?? 0}
                </div>
              )}
            </div>
          </div>

          <div className="card">
            <h2>Detected components ({profile.components?.length ?? 0})</h2>
            <table className="table">
              <thead>
                <tr>
                  <th>Component</th>
                  <th>Kind</th>
                  <th>Stack</th>
                  <th>Runtime</th>
                  <th>Support status</th>
                </tr>
              </thead>
              <tbody>
                {(profile.components ?? []).map((c: any) => (
                  <tr key={c.id}>
                    <td>
                      <strong>{c.name}</strong>
                      <div className="mono muted">{c.relativePath}</div>
                    </td>
                    <td>{c.kind.replace(/_/g, ' ')}</td>
                    <td>{c.frameworks.join(', ')}</td>
                    <td className="mono">{c.runtime || 'none'}</td>
                    <td>{statusPill(c.supportStatus)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <div className="card">
        <h2><Cpu size={16} /> Host technology adapter matrix</h2>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Shows which ecosystem adapters can execute on this computer right now vs. which are detected-only or missing a local runtime.
        </p>
        <table className="table">
          <thead>
            <tr>
              <th>Adapter</th>
              <th>Priority</th>
              <th>Required tools</th>
              <th>Host status</th>
              {uiMode === 'developer' && <th>Notes</th>}
            </tr>
          </thead>
          <tbody>
            {adapters.map((a) => (
              <tr key={a.id}>
                <td><strong>{a.name}</strong></td>
                <td>P{a.priority}</td>
                <td className="mono">{a.requiredToolchains.join(', ') || 'built-in'}</td>
                <td>{statusPill(a.status)}</td>
                {uiMode === 'developer' && <td className="muted">{a.limitations[0]}</td>}
              </tr>
            ))}
          </tbody>
        </table>

        {uiMode === 'developer' && toolchains.length > 0 && (
          <details>
            <summary className="details-summary">Probed host runtimes ({toolchains.filter((t) => t.available).length}/{toolchains.length} installed)</summary>
            <div className="row" style={{ marginTop: 8, gap: 6 }}>
              {toolchains.map((t) => (
                <span key={t.name} className={`pill ${t.available ? 'pill-ok' : 'pill-neutral'}`} title={t.setupHint}>
                  {t.name}: {t.available ? t.version : 'not installed'}
                </span>
              ))}
            </div>
          </details>
        )}
      </div>
    </>
  );
}
