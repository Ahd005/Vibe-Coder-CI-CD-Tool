import React, { useEffect, useState } from 'react';
import { Check, Package, Play, Plus } from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function WorkflowTestingPage({
  activeProject,
  onNotify,
}: {
  activeProject: any;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const [workflows, setWorkflows] = useState<any[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [packs, setPacks] = useState<any[]>([]);
  const [instruction, setInstruction] = useState('');
  const [selectedPack, setSelectedPack] = useState('generic');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    if (!activeProject?.id) return;
    const res = await apiRequest(`/api/projects/${activeProject.id}/workflows`);
    setWorkflows(res.workflows ?? []);
    setRuns(res.runs ?? []);
    setPacks(res.packs ?? []);
  };

  useEffect(() => {
    void load();
  }, [activeProject?.id]);

  if (!activeProject) {
    return <div className="card">Select a project to manage business workflow tests and optional domain packs.</div>;
  }

  const installPack = async (packId: string) => {
    setBusy(true);
    try {
      await apiRequest(`/api/projects/${activeProject.id}/workflows/install-pack`, {
        method: 'POST',
        body: JSON.stringify({ packId, approveImmediately: false }),
      });
      await load();
      onNotify(`Added optional "${packId}" workflow pack. Review and approve before executing.`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const proposeCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!instruction.trim()) return;
    setBusy(true);
    try {
      await apiRequest(`/api/projects/${activeProject.id}/workflows/propose`, {
        method: 'POST',
        body: JSON.stringify({ instruction: instruction.trim(), domainPack: selectedPack }),
      });
      setInstruction('');
      await load();
      onNotify('Proposed workflow created. Review its steps and click Approve before running.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const approve = async (wfId: string, approved: boolean) => {
    setBusy(true);
    try {
      await apiRequest(`/api/projects/${activeProject.id}/workflows/${wfId}/approve`, {
        method: 'POST',
        body: JSON.stringify({ approved }),
      });
      await load();
      onNotify(approved ? 'Workflow approved for isolated preview testing.' : 'Workflow unapproved.', 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const runWf = async (wfId: string) => {
    setBusy(true);
    try {
      const res = await apiRequest(`/api/projects/${activeProject.id}/workflows/${wfId}/run`, {
        method: 'POST',
        body: '{}',
      });
      await load();
      onNotify(res.result.summary, res.result.status === 'passed' ? 'ok' : 'err');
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
          <h1>Workflow testing &amp; optional domain packs</h1>
          <p>
            Core testing works on any application. Add optional domain packs (CRM, Booking, Education, Inventory, ERP, SaaS, E-Commerce) or describe a custom business rule to test inside isolated preview.
          </p>
        </div>
      </div>

      <form className="card" onSubmit={proposeCustom}>
        <h2><Plus size={16} /> Propose a custom workflow test</h2>
        <div className="row">
          <input
            className="input"
            style={{ flex: 1, minWidth: 260 }}
            placeholder='Example: "When an appointment is booked, another customer must not book the same slot"'
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            required
          />
          <select className="field" style={{ width: 160 }} value={selectedPack} onChange={(e) => setSelectedPack(e.target.value)}>
            {packs.map((p) => (
              <option key={p.id} value={p.id}>{p.id}</option>
            ))}
          </select>
          <button type="submit" className="btn btn-primary" disabled={busy}>Propose test</button>
        </div>
        <div className="muted" style={{ fontSize: 12.5 }}>
          Proposed workflows always start unapproved and never run destructive or live operations automatically.
        </div>
      </form>

      <div className="card">
        <h2><Package size={16} /> Optional domain packs</h2>
        <div className="grid-4">
          {packs.map((p) => (
            <div key={p.id} className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <strong>{p.name}</strong>
              <span className="muted" style={{ fontSize: 12.5, flex: 1 }}>{p.description}</span>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => installPack(p.id)}>
                Add pack
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <h2>Project workflows ({workflows.length})</h2>
        {workflows.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>No domain or custom workflows added for {activeProject.name} yet.</p>
        ) : (
          <div className="list-rows">
            {workflows.map((wf) => (
              <div key={wf.id} className="list-row">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <strong>{wf.name}</strong>
                    <span className="pill pill-neutral">{wf.domainPack}</span>
                    {statusPill(wf.approved ? 'ready' : 'blocked')}
                    <span className="muted" style={{ fontSize: 12 }}>risk: {wf.riskLevel}</span>
                  </div>
                  <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>{wf.description}</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {!wf.approved && (
                    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => approve(wf.id, true)}>
                      <Check size={13} /> Approve
                    </button>
                  )}
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy || !wf.approved} onClick={() => runWf(wf.id)}>
                    <Play size={13} /> Run
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {runs.length > 0 && (
        <div className="card">
          <h2>Recent workflow runs</h2>
          <table className="table">
            <thead>
              <tr><th>Workflow</th><th>Pack</th><th>Status</th><th>Summary</th></tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td><strong>{r.workflowName}</strong></td>
                  <td>{r.domainPack}</td>
                  <td>{statusPill(r.status)}</td>
                  <td className="muted">{r.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
