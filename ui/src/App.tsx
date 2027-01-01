import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  FolderGit2,
  Globe,
  History,
  LayoutDashboard,
  Rocket,
  Settings,
  Shield,
} from 'lucide-react';
import { apiRequest, getAuthToken, initApi } from './api';
import { DashboardPage } from './pages/DashboardPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { PipelinePage } from './pages/PipelinePage';
import { LivePreviewPage } from './pages/LivePreviewPage';
import { IssuesPage } from './pages/IssuesPage';
import { AiAssistantPage } from './pages/AiAssistantPage';
import { DeploymentsPage } from './pages/DeploymentsPage';
import { HistoryRollbackPage } from './pages/HistoryRollbackPage';
import { SecurityCenterPage } from './pages/SecurityCenterPage';

export default function App() {
  const [tab, setTab] = useState('dashboard');
  const [bootstrap, setBootstrap] = useState<{ dataDir: string; mcpCommand: string } | null>(null);
  const [summary, setSummary] = useState<any>(null);
  const [projects, setProjects] = useState<any[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [runs, setRuns] = useState<any[]>([]);
  const [preview, setPreview] = useState<any>(null);
  const [issues, setIssues] = useState<any[]>([]);
  const [repairPrompt, setRepairPrompt] = useState('');
  const [aiConfigs, setAiConfigs] = useState<any[]>([]);
  const [fixes, setFixes] = useState<any[]>([]);
  const [review, setReview] = useState<any>(null);
  const [deployMemory, setDeployMemory] = useState<{ currentDeployment: any; lastSuccessfulDeployment: any; history: any[] }>({
    currentDeployment: null,
    lastSuccessfulDeployment: null,
    history: [],
  });
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [liveLog, setLiveLog] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ msg: string; kind: 'ok' | 'err' } | null>(null);

  const notify = (msg: string, kind: 'ok' | 'err' = 'ok') => {
    setNotice({ msg, kind });
    setTimeout(() => setNotice((prev) => (prev?.msg === msg ? null : prev)), 6000);
  };

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const refreshGlobal = async () => {
    const [dash, projRes, cfgRes, auditRes] = await Promise.all([
      apiRequest('/api/dashboard'),
      apiRequest('/api/projects'),
      apiRequest('/api/ai/configs'),
      apiRequest('/api/audit-logs'),
    ]);
    setSummary(dash);
    setProjects(projRes.projects);
    setAiConfigs(cfgRes.configs);
    setAuditLogs(auditRes.logs);
    setActiveProjectId((cur) => {
      if (cur && projRes.projects.some((p: any) => p.id === cur)) return cur;
      return projRes.projects[0]?.id ?? '';
    });
  };

  const refreshProjectData = async (pid: string) => {
    if (!pid) return;
    const [runsRes, prevRes, issRes, fixRes, depRes, revRes] = await Promise.all([
      apiRequest(`/api/projects/${pid}/pipeline/runs`),
      apiRequest(`/api/projects/${pid}/preview/health`),
      apiRequest(`/api/projects/${pid}/issues`),
      apiRequest(`/api/projects/${pid}/fixes`),
      apiRequest(`/api/projects/${pid}/deployments`),
      apiRequest(`/api/projects/${pid}/deployment/review`),
    ]);
    setRuns(runsRes.runs);
    setPreview(prevRes.preview);
    setIssues(issRes.issues);
    setRepairPrompt(issRes.repairPrompt);
    setFixes(fixRes.fixes);
    setDeployMemory(depRes);
    setReview(revRes.review);
  };

  useEffect(() => {
    let es: EventSource | null = null;
    initApi()
      .then(async (info) => {
        setBootstrap({ dataDir: info.dataDir, mcpCommand: info.mcpCommand });
        await refreshGlobal();
        es = new EventSource(`/api/events?token=${encodeURIComponent(getAuthToken())}`);
        es.onmessage = (evt) => {
          try {
            const data = JSON.parse(evt.data);
            if (data.type === 'log_chunk' && data.payload?.chunk) {
              setLiveLog((prev) => (prev + data.payload.chunk).slice(-12000));
            } else if (data.type === 'stage_updated' || data.type === 'run_completed') {
              void refreshGlobal();
              if (data.projectId) void refreshProjectData(data.projectId);
            }
          } catch {
            // ignore
          }
        };
      })
      .catch((err) => notify(err.message, 'err'));

    return () => es?.close();
  }, []);

  useEffect(() => {
    if (activeProjectId) {
      void refreshProjectData(activeProjectId);
    }
  }, [activeProjectId]);

  const runPipeline = async (approveInstall = false) => {
    if (!activeProjectId) return;
    setBusy(true);
    setLiveLog('');
    setTab('pipeline');
    try {
      const res = await apiRequest(`/api/projects/${activeProjectId}/pipeline/run`, {
        method: 'POST',
        body: JSON.stringify({ approveInstall }),
      });
      await refreshGlobal();
      await refreshProjectData(activeProjectId);
      notify(`Pipeline ${res.run.status.toUpperCase()}: ${res.run.summary}`, res.run.status === 'passed' ? 'ok' : 'err');
    } catch (err: any) {
      notify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const navItems = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'projects', label: 'Projects', icon: FolderGit2 },
    { id: 'pipeline', label: 'Pipeline & Tests', icon: Activity },
    { id: 'preview', label: 'Live Preview', icon: Globe },
    { id: 'issues', label: 'Issues & Reports', icon: AlertTriangle, badge: summary?.openIssueCount || 0 },
    { id: 'ai', label: 'AI Assistant & MCP', icon: Bot },
    { id: 'deployments', label: 'Deploy Review', icon: Rocket },
    { id: 'history', label: 'History & Rollbacks', icon: History },
    { id: 'security', label: 'Security Center', icon: Shield },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-logo">V</div>
          <div>
            <div className="brand-title">VibeCI</div>
            <div className="brand-sub">Local-First AI DevOps</div>
          </div>
        </div>

        <div className="project-picker">
          <label>Active Project</label>
          <select value={activeProjectId} onChange={(e) => setActiveProjectId(e.target.value)}>
            {projects.length === 0 ? (
              <option value="">No project connected</option>
            ) : (
              projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))
            )}
          </select>
        </div>

        <nav className="nav">
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                className={`nav-btn ${tab === item.id ? 'active' : ''}`}
                onClick={() => setTab(item.id)}
              >
                <Icon size={16} />
                <span>{item.label}</span>
                {item.badge ? <span className="nav-badge">{item.badge}</span> : null}
              </button>
            );
          })}
        </nav>

        <div className="muted" style={{ fontSize: 11, padding: '0 6px' }}>
          127.0.0.1 Local Engine · SQLite Persisted
        </div>
      </aside>

      <main className="main">
        {notice && <div className={`banner ${notice.kind === 'ok' ? 'banner-ok' : 'banner-err'}`}>{notice.msg}</div>}

        {tab === 'dashboard' && (
          <DashboardPage
            summary={summary}
            activeProject={activeProject}
            onNavigate={setTab}
            onRunPipeline={() => void runPipeline(false)}
            busy={busy}
          />
        )}

        {tab === 'projects' && (
          <ProjectsPage
            projects={projects}
            activeProject={activeProject}
            onSelectProject={setActiveProjectId}
            onRefresh={refreshGlobal}
            onNotify={notify}
          />
        )}

        {tab === 'pipeline' && (
          <PipelinePage
            activeProject={activeProject}
            runs={runs}
            liveLog={liveLog}
            busy={busy}
            onRunPipeline={(approve) => void runPipeline(approve)}
            onRefresh={async () => {
              await refreshGlobal();
              if (activeProjectId) await refreshProjectData(activeProjectId);
            }}
            onNotify={notify}
          />
        )}

        {tab === 'preview' && (
          <LivePreviewPage
            activeProject={activeProject}
            preview={preview}
            onSetPreview={setPreview}
            onNotify={notify}
          />
        )}

        {tab === 'issues' && (
          <IssuesPage activeProject={activeProject} issues={issues} repairPrompt={repairPrompt} onNotify={notify} />
        )}

        {tab === 'ai' && (
          <AiAssistantPage
            activeProject={activeProject}
            configs={aiConfigs}
            fixes={fixes}
            mcpCommand={bootstrap?.mcpCommand ?? 'node server/dist/mcp/mcpServer.js'}
            onRefresh={async () => {
              await refreshGlobal();
              if (activeProjectId) await refreshProjectData(activeProjectId);
            }}
            onNotify={notify}
          />
        )}

        {tab === 'deployments' && (
          <DeploymentsPage
            activeProject={activeProject}
            review={review}
            onRefreshReview={async (ver) => {
              if (!activeProjectId) return;
              const q = ver ? `?version=${encodeURIComponent(ver)}` : '';
              const res = await apiRequest(`/api/projects/${activeProjectId}/deployment/review${q}`);
              setReview(res.review);
            }}
            onDeployed={async () => {
              await refreshGlobal();
              if (activeProjectId) await refreshProjectData(activeProjectId);
              setTab('history');
            }}
            onNotify={notify}
          />
        )}

        {tab === 'history' && (
          <HistoryRollbackPage
            activeProject={activeProject}
            memory={deployMemory}
            onRefresh={async () => {
              await refreshGlobal();
              if (activeProjectId) await refreshProjectData(activeProjectId);
            }}
            onNotify={notify}
          />
        )}

        {tab === 'security' && (
          <SecurityCenterPage
            activeProject={activeProject}
            auditLogs={auditLogs}
            onRefresh={refreshGlobal}
            onNotify={notify}
          />
        )}

        {tab === 'settings' && (
          <>
            <div className="page-header">
              <div>
                <h1>Settings &amp; Local Engine Info</h1>
                <p>VibeCI runs locally with zero mandatory cloud dependency.</p>
              </div>
            </div>
            <div className="card">
              <h3>Local Storage &amp; MCP Entrypoint</h3>
              <table className="table">
                <tbody>
                  <tr><th>Engine Binding</th><td className="mono">127.0.0.1 (Loopback Only)</td></tr>
                  <tr><th>Data Directory</th><td className="mono">{bootstrap?.dataDir}</td></tr>
                  <tr><th>MCP Server Command</th><td className="mono">{bootstrap?.mcpCommand}</td></tr>
                  <tr><th>Permission Policy</th><td>Deny-by-default for dependency installs, file patches, deployments, and rollbacks</td></tr>
                  <tr><th>Remote Deploy Mode</th><td>Disabled by default (local managed deployment active)</td></tr>
                </tbody>
              </table>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
