import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  Database,
  FolderGit2,
  GitBranch,
  Globe,
  History,
  Layers,
  LayoutDashboard,
  ListChecks,
  Rocket,
  Settings,
  Shield,
} from 'lucide-react';
import { apiRequest, getAuthToken, initApi } from './api';
import { DashboardPage } from './pages/DashboardPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ArchitecturePage } from './pages/ArchitecturePage';
import { PipelinePage } from './pages/PipelinePage';
import { LivePreviewPage } from './pages/LivePreviewPage';
import { WorkflowTestingPage } from './pages/WorkflowTestingPage';
import { DatabaseCenterPage } from './pages/DatabaseCenterPage';
import { IssuesPage } from './pages/IssuesPage';
import { AiAssistantPage } from './pages/AiAssistantPage';
import { DeploymentsPage } from './pages/DeploymentsPage';
import { HistoryRollbackPage } from './pages/HistoryRollbackPage';
import { SecurityCenterPage } from './pages/SecurityCenterPage';
import { VersionManagerPage } from './pages/VersionManagerPage';

export default function App() {
  const [tab, setTab] = useState('dashboard');
  const [uiMode, setUiMode] = useState<'beginner' | 'developer'>('beginner');
  const [bootstrap, setBootstrap] = useState<any>(null);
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
  const [deployMemory, setDeployMemory] = useState<any>({
    currentAttempt: null,
    activeRelease: null,
    lastSuccessfulRelease: null,
    previousSuccessfulRelease: null,
    rollbackAvailable: false,
    releases: [],
    attempts: [],
    recoveryNotices: [],
  });
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [healthReadiness, setHealthReadiness] = useState<any>(null);
  const [latestQualityRun, setLatestQualityRun] = useState<any>(null);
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
    const [runsRes, prevRes, issRes, fixRes, depRes, revRes, healthRes, qaRes] = await Promise.all([
      apiRequest(`/api/projects/${pid}/pipeline/runs`),
      apiRequest(`/api/projects/${pid}/preview/health`),
      apiRequest(`/api/projects/${pid}/issues`),
      apiRequest(`/api/projects/${pid}/fixes`),
      apiRequest(`/api/projects/${pid}/deployments`),
      apiRequest(`/api/projects/${pid}/deployment/review`),
      apiRequest(`/api/projects/${pid}/quality/readiness`),
      apiRequest(`/api/projects/${pid}/quality/runs`),
    ]);
    setRuns(runsRes.runs);
    setPreview(prevRes.preview);
    setIssues(issRes.issues);
    setRepairPrompt(issRes.repairPrompt);
    setFixes(fixRes.fixes);
    setDeployMemory(depRes);
    setReview(revRes.review);
    setHealthReadiness(healthRes.readiness);
    setLatestQualityRun(qaRes.runs?.[0] ?? null);
  };

  useEffect(() => {
    let es: EventSource | null = null;
    initApi()
      .then(async (info) => {
        setBootstrap(info);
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
    if (activeProjectId) void refreshProjectData(activeProjectId);
  }, [activeProjectId]);

  const runTestMyApp = async () => {
    if (!activeProjectId) return;
    setBusy(true);
    setLiveLog('');
    try {
      const res = await apiRequest(`/api/projects/${activeProjectId}/quality/test-my-app`, {
        method: 'POST',
        body: JSON.stringify({ approveInstall: false }),
      });
      setLatestQualityRun(res.run);
      await refreshGlobal();
      await refreshProjectData(activeProjectId);
      notify(res.run.plainLanguageSummary, res.run.status === 'passed' ? 'ok' : 'err');
    } catch (err: any) {
      notify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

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
      notify(`Pipeline ${res.run.status}: ${res.run.summary}`, res.run.status === 'passed' ? 'ok' : 'err');
    } catch (err: any) {
      notify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const backupDb = async () => {
    try {
      const res = await apiRequest('/api/system/backup', { method: 'POST', body: '{}' });
      notify(`SQLite backup saved to ${res.backupPath}`, 'ok');
    } catch (err: any) {
      notify(err.message, 'err');
    }
  };

  const openIssuesCount = issues.filter((i) => i.status === 'open').length;

  const primaryNav = [
    { id: 'dashboard', label: 'Overview', icon: LayoutDashboard },
    { id: 'projects', label: 'Projects', icon: FolderGit2 },
    { id: 'architecture', label: 'Architecture', icon: Layers },
    { id: 'pipeline', label: 'Build & tests', icon: Activity },
    { id: 'workflows', label: 'Workflow tests', icon: ListChecks },
    { id: 'preview', label: 'Live preview', icon: Globe },
    { id: 'databases', label: 'Databases', icon: Database },
    { id: 'issues', label: 'Issues', icon: AlertTriangle, badge: openIssuesCount },
  ];

  const secondaryNav = [
    { id: 'ai', label: 'AI & MCP', icon: Bot },
    { id: 'deployments', label: 'Deploy review', icon: Rocket },
    { id: 'history', label: 'Releases', icon: History },
    { id: 'versions', label: 'Version control', icon: GitBranch },
    { id: 'security', label: 'Security', icon: Shield },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="Workspace navigation">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">V</div>
          <div>
            <div className="brand-title">VibeCI</div>
            <div className="brand-sub">Local build &amp; preview</div>
          </div>
        </div>

        <div className="project-picker">
          <div className="project-picker-header">
            <label htmlFor="project-select">Project</label>
            <button type="button" className="text-link-btn" onClick={() => setTab('projects')}>
              Add project
            </button>
          </div>
          <select id="project-select" value={activeProjectId} onChange={(e) => setActiveProjectId(e.target.value)}>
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

        <div className="row" style={{ padding: '0 4px', gap: 4 }}>
          <button
            type="button"
            className={`btn btn-sm ${uiMode === 'beginner' ? 'btn-primary' : ''}`}
            style={{ flex: 1 }}
            onClick={() => setUiMode('beginner')}
          >
            Beginner
          </button>
          <button
            type="button"
            className={`btn btn-sm ${uiMode === 'developer' ? 'btn-primary' : ''}`}
            style={{ flex: 1 }}
            onClick={() => setUiMode('developer')}
          >
            Developer
          </button>
        </div>

        <nav className="nav">
          {primaryNav.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-btn ${tab === item.id ? 'active' : ''}`}
                aria-current={tab === item.id ? 'page' : undefined}
                onClick={() => setTab(item.id)}
              >
                <Icon size={16} strokeWidth={1.75} />
                <span>{item.label}</span>
                {item.badge ? <span className="nav-badge">{item.badge}</span> : null}
              </button>
            );
          })}

          <div className="nav-group-gap" role="separator" />

          {secondaryNav.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-btn ${tab === item.id ? 'active' : ''}`}
                aria-current={tab === item.id ? 'page' : undefined}
                onClick={() => setTab(item.id)}
              >
                <Icon size={16} strokeWidth={1.75} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <span className="status-dot status-dot-ok" aria-hidden="true" />
          <span className="mono">127.0.0.1</span>
          <span>SQLite {bootstrap?.runtimeInfo?.dbIntegrity ?? 'ok'}</span>
        </div>
      </aside>

      <main className="main">
        {notice && (
          <div className={`banner ${notice.kind === 'ok' ? 'banner-ok' : 'banner-err'}`} role="status">
            {notice.msg}
          </div>
        )}

        {tab === 'dashboard' && (
          <DashboardPage
            summary={summary}
            activeProject={activeProject}
            preview={preview}
            issues={issues}
            runs={runs}
            deployMemory={deployMemory}
            healthReadiness={healthReadiness}
            latestQualityRun={latestQualityRun}
            onNavigate={setTab}
            onRunPipeline={() => void runPipeline(false)}
            onTestMyApp={() => void runTestMyApp()}
            onNotify={notify}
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

        {tab === 'architecture' && (
          <ArchitecturePage
            activeProject={activeProject}
            uiMode={uiMode}
            onNotify={notify}
            onRefresh={async () => {
              await refreshGlobal();
              if (activeProjectId) await refreshProjectData(activeProjectId);
            }}
          />
        )}

        {tab === 'workflows' && (
          <WorkflowTestingPage activeProject={activeProject} onNotify={notify} />
        )}

        {tab === 'databases' && (
          <DatabaseCenterPage activeProject={activeProject} onNotify={notify} />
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
          <LivePreviewPage activeProject={activeProject} preview={preview} onSetPreview={setPreview} onNotify={notify} />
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

        {tab === 'versions' && (
          <VersionManagerPage
            activeProject={activeProject}
            onNotify={notify}
            onRefresh={async () => {
              await refreshGlobal();
              if (activeProjectId) await refreshProjectData(activeProjectId);
            }}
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
                <h1>Engine settings</h1>
                <p>Local server bindings, database health, credential vault, and MCP command.</p>
              </div>
              <button type="button" className="btn btn-primary" onClick={backupDb}>
                <Database size={14} /> Back up database
              </button>
            </div>
            <div className="card">
              <h2>Runtime details</h2>
              <table className="table">
                <tbody>
                  <tr><th>Listen address</th><td className="mono">127.0.0.1 (Host and CSRF validated)</td></tr>
                  <tr><th>Node.js</th><td className="mono">{bootstrap?.runtimeInfo?.nodeVersion}</td></tr>
                  <tr><th>Credential store</th><td className="mono">{bootstrap?.runtimeInfo?.credentialBackend}</td></tr>
                  <tr><th>Container sandbox</th><td>{bootstrap?.runtimeInfo?.sandboxAvailable ? 'Docker detected' : 'Not installed (Trusted Local Mode)'}</td></tr>
                  <tr><th>Database integrity</th><td className="mono">{bootstrap?.runtimeInfo?.dbIntegrity} (worker thread, WAL)</td></tr>
                  <tr><th>Data folder</th><td className="mono">{bootstrap?.dataDir}</td></tr>
                  <tr><th>MCP command</th><td className="mono">{bootstrap?.mcpCommand}</td></tr>
                </tbody>
              </table>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
