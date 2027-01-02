import readline from 'node:readline';
import { VibeCiEngine } from '../core/engine.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Scoped MCP tools delegating strictly to the shared VibeCiEngine service layer.
 * Never directly manages SQLite or bypasses human approval gates.
 * Operational logs go strictly to stderr; stdout is reserved exclusively for JSON-RPC frames.
 */
const TOOL_DEFINITIONS = [
  // READ-ONLY TOOLS
  {
    name: 'inspect_project',
    description: '[Read-Only] Inspect connected projects or a specific project metadata, execution mode, Git branch, and commit.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string', description: 'Optional project ID; omit to list all projects.' } },
    },
  },
  {
    name: 'get_project_analysis',
    description: '[Read-Only] Run read-only static analysis to detect frameworks, support levels, API routes, databases, and commands.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_pipeline_status',
    description: '[Read-Only] Retrieve recent pipeline run statuses and stage summaries for a project.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_error_report',
    description: '[Read-Only] Retrieve structured, secret-masked CI/CD diagnostic issues and copyable AI repair prompt.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'inspect_application_health',
    description: '[Read-Only] Inspect live preview health for frontend, backend, API endpoints, isolated DB, and runtime errors.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_preview_status',
    description: '[Read-Only] Alias for inspect_application_health returning current preview runtime state.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_deployment_history',
    description: '[Read-Only] Retrieve current attempt, active release, last successful release, previous successful release, and full history.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_deployment_diff',
    description: '[Read-Only] Retrieve changed files, dependencies, migrations, and optional release comparison.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_project_health_readiness',
    description: '[Read-Only] Get beginner-friendly Project Health & Readiness summary (frontend, backend, DB, browser automation, Docker sandbox).',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_browser_test_reports',
    description: '[Read-Only] Retrieve Playwright visual browser test reports, screenshots metadata, console errors, failed requests, and broken images.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  // ACTION TOOLS (strictly permission-checked; never auto-deploy or auto-mutate project files)
  {
    name: 'run_browser_tests',
    description: '[Action] Run Playwright visual browser testing against the project Safe Preview URL (captures screenshots, console/network errors, broken images, interactive flows).',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'run_quality_agent',
    description: '[Action] Run the one-click Test My Application AI Quality Agent (Analyse -> Build -> Test -> Safe Preview -> Playwright Browser Tests). Never mutates files or auto-deploys.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'request_build',
    description: '[Action] Run the detected build/typecheck stages for a project.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'request_test',
    description: '[Action] Run the detected test and security scan stages for a project.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'propose_code_fix',
    description: '[Action] Submit a targeted code fix proposal for developer review. Never mutates files until developer approves.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        issueId: { type: 'string' },
        title: { type: 'string' },
        explanation: { type: 'string' },
        filePath: { type: 'string' },
        searchBlock: { type: 'string' },
        replaceBlock: { type: 'string' },
      },
      required: ['projectId', 'title', 'explanation', 'filePath', 'searchBlock', 'replaceBlock'],
    },
  },
  {
    name: 'request_fix_review',
    description: '[Action] List pending fix proposals awaiting developer approval for a project.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'request_deployment_review',
    description: '[Action] Prepare a deployment review package and log an approval request for the developer (never deploys automatically).',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, version: { type: 'string' } },
      required: ['projectId'],
    },
  },
  {
    name: 'get_application_profile',
    description: '[Read-Only] Return the structured ApplicationProfile separating business domain, architecture, technology stack, topology, and adapter support status.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_adapter_support_matrix',
    description: '[Read-Only] Return all registered technology adapters, probed host runtimes, and capability support statuses.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_pipeline_plan',
    description: '[Read-Only] Return the dynamically generated DAG pipeline plan for a project without executing it.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'list_workflows',
    description: '[Read-Only] List configured custom workflows, optional domain packs, and recent workflow test runs.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'propose_workflow_test',
    description: '[Action] Propose a business workflow test from natural language (always requires developer approval before execution).',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, instruction: { type: 'string' }, domainPack: { type: 'string' } },
      required: ['projectId', 'instruction'],
    },
  },
  {
    name: 'get_security_coverage',
    description: '[Read-Only] Run local security scan and report scanner coverage, cache freshness, and gaps honestly.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, networkMode: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_version_overview',
    description: '[Read-Only] Inspect the two-state version control overview (OLD/STABLE vs CURRENT/DEVELOPMENT, recovery tags, comparison diff, and switch history).',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'create_recovery_checkpoint',
    description: '[Action] Create an immutable Git recovery checkpoint tag and uncommitted-change backup before version changes (never switches branches automatically).',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, reason: { type: 'string' } }, required: ['projectId'] },
  },
];

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new Error(`Invalid MCP input: '${key}' must be a non-empty string.`);
  }
  return v.trim();
}

export async function handleMcpToolCall(
  engine: VibeCiEngine,
  toolName: string,
  args: Record<string, unknown>
): Promise<unknown> {
  // Central throttling enforced inside shared engine across HTTP + all MCP clients
  engine.concurrency.checkThrottle(`mcp:${toolName}`, 30, 60_000);
  engine.concurrency.checkThrottle('mcp:global', 60, 60_000);

  switch (toolName) {
    case 'inspect_project': {
      const pid = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : null;
      return pid ? await engine.projects.getProject(pid) : await engine.projects.listProjects();
    }
    case 'get_project_analysis':
    case 'analyse_project':
      return await engine.projects.reanalyseProject(requireString(args, 'projectId'));
    case 'get_pipeline_status':
      return await engine.pipelines.listRuns(requireString(args, 'projectId'), 10);
    case 'get_error_report': {
      const projectId = requireString(args, 'projectId');
      const project = await engine.projects.getProject(projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      const fws = project.analysis?.frameworks ?? [];
      const issues = await engine.diagnostics.listIssues(projectId, true, fws);
      const repairPrompt = engine.ai.buildCopyableRepairPrompt(project.name, issues, fws);
      return { projectId, projectName: project.name, openIssueCount: issues.length, issues, repairPrompt };
    }
    case 'inspect_application_health':
    case 'get_preview_status':
    case 'inspect_application':
      return await engine.previews.inspectPreview(requireString(args, 'projectId'));
    case 'get_deployment_history':
      return await engine.deployments.getDeploymentMemory(requireString(args, 'projectId'));
    case 'get_deployment_diff':
    case 'get_deployment_preview':
      return await engine.deployments.buildDeploymentReview(requireString(args, 'projectId'));
    case 'get_project_health_readiness':
      return await engine.qualityAgent.getProjectHealthReadiness(requireString(args, 'projectId'));
    case 'get_browser_test_reports':
      return await engine.browserAgent.listReports(requireString(args, 'projectId'), 5);
    case 'run_browser_tests': {
      const projectId = requireString(args, 'projectId');
      const pv = await engine.previews.inspectPreview(projectId);
      if (!pv.running || !pv.previewUrl) {
        throw new Error('Safe Preview is not running. Start Safe Preview or call run_quality_agent first.');
      }
      return await engine.browserAgent.runBrowserTests({
        projectId,
        previewSessionId: pv.sessionId ?? null,
        targetUrl: pv.previewUrl,
      });
    }
    case 'run_quality_agent': {
      const projectId = requireString(args, 'projectId');
      return await engine.concurrency.withProjectLock(projectId, 'pipeline', () =>
        engine.qualityAgent.runTestMyApplication({ projectId })
      );
    }
    case 'request_build':
    case 'run_build': {
      const projectId = requireString(args, 'projectId');
      return await engine.concurrency.withProjectLock(projectId, 'pipeline', () =>
        engine.pipelines.runPipeline({
          projectId,
          trigger: 'mcp',
          stageFilter: ['readiness', 'typecheck', 'lint', 'build'],
        })
      );
    }
    case 'request_test':
    case 'run_tests':
    case 'validate_code_changes': {
      const projectId = requireString(args, 'projectId');
      return await engine.concurrency.withProjectLock(projectId, 'pipeline', () =>
        engine.pipelines.runPipeline({
          projectId,
          trigger: 'mcp',
          stageFilter: ['test', 'security'],
        })
      );
    }
    case 'propose_code_fix':
      return await engine.ai.proposeFix({
        projectId: requireString(args, 'projectId'),
        issueId: typeof args.issueId === 'string' ? args.issueId : null,
        source: 'mcp',
        title: requireString(args, 'title'),
        explanation: requireString(args, 'explanation'),
        filePath: requireString(args, 'filePath'),
        searchBlock: requireString(args, 'searchBlock'),
        replaceBlock: typeof args.replaceBlock === 'string' ? args.replaceBlock : '',
      });
    case 'request_fix_review':
      return {
        status: 'awaiting_developer_review',
        proposals: await engine.ai.listFixProposals(requireString(args, 'projectId')),
      };
    case 'get_application_profile':
      return await engine.projects.getApplicationProfile(requireString(args, 'projectId'));
    case 'get_adapter_support_matrix':
      return {
        adapters: engine.adapters.listAdapters(),
        toolchains: Array.from(engine.adapters.probeToolchains().values()),
      };
    case 'get_pipeline_plan': {
      const p = await engine.projects.reanalyseProject(requireString(args, 'projectId'));
      return engine.pipelines.planner.plan({
        project: p,
        analysis: p.analysis!,
        networkMode: p.config?.networkMode ?? 'local',
        sandboxAvailable: engine.processManager.sandboxAvailable,
      });
    }
    case 'list_workflows': {
      const pid = requireString(args, 'projectId');
      return {
        workflows: await engine.workflows.listWorkflows(pid),
        runs: await engine.workflows.listWorkflowRuns(pid),
        packs: engine.workflows.listDomainPacks(),
      };
    }
    case 'propose_workflow_test':
      return await engine.workflows.proposeWorkflowFromNaturalLanguage(
        requireString(args, 'projectId'),
        requireString(args, 'instruction'),
        (typeof args.domainPack === 'string' ? args.domainPack : 'generic') as never
      );
    case 'get_security_coverage': {
      const p = await engine.projects.reanalyseProject(requireString(args, 'projectId'));
      return await engine.securityScanner.scanProject({
        projectRoot: p.localPath,
        analysis: p.analysis!,
        networkMode: (typeof args.networkMode === 'string' ? args.networkMode : p.config?.networkMode ?? 'local') as never,
      });
    }
    case 'get_version_overview': {
      const p = await engine.projects.getProject(requireString(args, 'projectId'));
      if (!p) throw new Error('Project not found');
      return await engine.versions.getVersionOverview({ projectId: p.id, projectName: p.name, repoPath: p.localPath });
    }
    case 'create_recovery_checkpoint': {
      const p = await engine.projects.getProject(requireString(args, 'projectId'));
      if (!p) throw new Error('Project not found');
      return await engine.versions.createRecoveryCheckpoint(
        { projectId: p.id, projectName: p.name, repoPath: p.localPath },
        { reason: typeof args.reason === 'string' ? args.reason : 'MCP pre-change recovery checkpoint', actor: 'mcp', stashDirtyWork: false }
      );
    }
    case 'request_deployment_review':
    case 'request_deployment_approval': {
      const projectId = requireString(args, 'projectId');
      const review = await engine.deployments.buildDeploymentReview(
        projectId,
        typeof args.version === 'string' ? args.version : undefined
      );
      await engine.repo.insertAudit(
        'mcp',
        'deployment.request_review',
        projectId,
        'allowed',
        `MCP opened deployment approval review for ${review.version} (readiness: ${review.quality.productionReadiness})`
      );
      return {
        status: 'awaiting_developer_approval',
        message: 'MCP cannot approve or execute deployments. The developer must explicitly approve this deployment in VibeCI.',
        review,
      };
    }
    default:
      throw new Error(`Unknown MCP tool: ${toolName}`);
  }
}

export async function startStdioMcpServer(dataDir?: string): Promise<void> {
  const engine = await VibeCiEngine.create(dataDir);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const callTimestamps: number[] = [];

  const send = (msg: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  process.stderr.write('[vibeci-mcp] Ready on stdio (shared VibeCiEngine service layer)\n');

  let lineQueue = Promise.resolve();
  rl.on('line', (line) => {
    lineQueue = lineQueue.then(() => handleLine(line));
  });

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const id = req.id ?? null;
    try {
      if (req.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'vibeci-mcp', version: '2.0.0' },
          },
        });
      } else if (req.method === 'notifications/initialized') {
        // notification — no reply
      } else if (req.method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } });
      } else if (req.method === 'tools/call') {
        const now = Date.now();
        while (callTimestamps.length > 0 && now - callTimestamps[0] > 60_000) callTimestamps.shift();
        if (callTimestamps.length >= 60) {
          throw new Error('Rate limit exceeded: max 60 MCP tool calls per minute.');
        }
        callTimestamps.push(now);

        const name = String(req.params?.name ?? '');
        const toolArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
        const data = await handleMcpToolCall(engine, name, toolArgs);
        const maskedText = engine.security.maskSecrets(JSON.stringify(data, null, 2));
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: maskedText }] },
        });
      } else if (id !== null) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } });
      }
    } catch (err) {
      const msg = engine.security.maskSecrets((err as Error).message);
      process.stderr.write(`[vibeci-mcp] Error handling ${req.method}: ${msg}\n`);
      if (id !== null) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: msg } });
      }
    }
  };

  rl.on('close', () => {
    void lineQueue.finally(() => engine.shutdown().finally(() => process.exit(0)));
  });
}

const isDirect = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('mcpServer.js');
if (isDirect) {
  startStdioMcpServer().catch((err) => {
    process.stderr.write(`[vibeci-mcp] Fatal startup error: ${String(err)}\n`);
    process.exit(1);
  });
}
