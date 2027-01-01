import readline from 'node:readline';
import { VibeCiEngine } from '../core/engine.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
  {
    name: 'inspect_project',
    description: 'Inspect connected projects or a specific project metadata, Git branch, commit, and detected architecture.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string', description: 'Optional project ID; omit to list all connected projects.' } },
    },
  },
  {
    name: 'analyse_project',
    description: 'Run read-only static analysis on a connected project to detect frameworks, API routes, databases, migrations, and commands.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId'],
    },
  },
  {
    name: 'run_build',
    description: 'Execute the real detected build/typecheck pipeline stages for a project.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId'],
    },
  },
  {
    name: 'run_tests',
    description: 'Execute the real detected test and security pipeline stages for a project.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId'],
    },
  },
  {
    name: 'inspect_application',
    description: 'Inspect live preview health for frontend, backend, API endpoints, isolated test database, and runtime errors.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        startIfStopped: { type: 'boolean', description: 'Start the isolated local preview if not currently running.' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'get_error_report',
    description: 'Retrieve structured, secret-masked CI/CD diagnostic issues and a repair brief for a project.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId'],
    },
  },
  {
    name: 'propose_code_fix',
    description: 'Submit a targeted code fix proposal for developer review. Never mutates files until the developer approves.',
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
    name: 'validate_code_changes',
    description: 'Re-run the full verification pipeline (build, test, security) to validate recent changes.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId'],
    },
  },
  {
    name: 'get_deployment_preview',
    description: 'Generate the complete deployment review (changes, preview health, quality report, risks, rollback plan).',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId'],
    },
  },
  {
    name: 'get_deployment_history',
    description: 'Retrieve current deployment, last successful deployment, and complete persistent deployment history.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId'],
    },
  },
  {
    name: 'request_deployment_approval',
    description: 'Prepare a deployment review package and log an approval request for the developer (never deploys without explicit human approval).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        version: { type: 'string' },
      },
      required: ['projectId'],
    },
  },
];

export async function handleMcpToolCall(
  engine: VibeCiEngine,
  toolName: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const projectId = args.projectId ? String(args.projectId) : '';

  switch (toolName) {
    case 'inspect_project':
      return projectId ? engine.projects.getProject(projectId) : engine.projects.listProjects();
    case 'analyse_project':
      return await engine.projects.reanalyseProject(projectId);
    case 'run_build':
      return await engine.pipelines.runPipeline({
        projectId,
        trigger: 'mcp',
        stageFilter: ['readiness', 'typecheck', 'lint', 'build'],
      });
    case 'run_tests':
      return await engine.pipelines.runPipeline({
        projectId,
        trigger: 'mcp',
        stageFilter: ['test', 'security'],
      });
    case 'inspect_application': {
      const current = await engine.previews.inspectPreview(projectId);
      if (!current.running && args.startIfStopped) {
        return await engine.previews.startPreview(projectId);
      }
      return current;
    }
    case 'get_error_report': {
      const project = engine.projects.getProject(projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      const issues = engine.diagnostics.listIssues(projectId, true);
      const repairPrompt = engine.ai.buildCopyableRepairPrompt(project.name, issues);
      return { projectId, projectName: project.name, openIssueCount: issues.length, issues, repairPrompt };
    }
    case 'propose_code_fix':
      return engine.ai.proposeFix({
        projectId,
        issueId: args.issueId ? String(args.issueId) : null,
        source: 'mcp',
        title: String(args.title),
        explanation: String(args.explanation),
        filePath: String(args.filePath),
        searchBlock: String(args.searchBlock),
        replaceBlock: String(args.replaceBlock),
      });
    case 'validate_code_changes':
      return await engine.pipelines.runPipeline({ projectId, trigger: 'mcp' });
    case 'get_deployment_preview':
      return await engine.deployments.buildDeploymentReview(projectId);
    case 'get_deployment_history':
      return engine.deployments.getDeploymentMemory(projectId);
    case 'request_deployment_approval': {
      const review = await engine.deployments.buildDeploymentReview(
        projectId,
        args.version ? String(args.version) : undefined
      );
      engine.db.insertAudit(
        'mcp',
        'deployment.request_approval',
        projectId,
        'allowed',
        `MCP requested developer approval for ${review.version} (readiness: ${review.quality.productionReadiness})`
      );
      return {
        status: 'awaiting_developer_approval',
        message: 'Deployment cannot execute automatically from MCP. Present this review to the developer to approve in the VibeCI dashboard.',
        review,
      };
    }
    default:
      throw new Error(`Unknown MCP tool: ${toolName}`);
  }
}

/**
 * Starts a standard MCP stdio JSON-RPC 2.0 server when invoked directly (`node server/dist/mcp/mcpServer.js`).
 */
export function startStdioMcpServer(dataDir?: string): void {
  const engine = new VibeCiEngine(dataDir);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  const send = (msg: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  rl.on('line', async (line) => {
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
            serverInfo: { name: 'vibeci-mcp', version: '1.0.0' },
          },
        });
      } else if (req.method === 'notifications/initialized') {
        // no-op notification
      } else if (req.method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } });
      } else if (req.method === 'tools/call') {
        const name = String(req.params?.name ?? '');
        const toolArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
        const data = await handleMcpToolCall(engine, name, toolArgs);
        const maskedText = engine.security.maskSecrets(JSON.stringify(data, null, 2));
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: maskedText }],
          },
        });
      } else if (id !== null) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } });
      }
    } catch (err) {
      if (id !== null) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: engine.security.maskSecrets((err as Error).message) },
        });
      }
    }
  });

  rl.on('close', () => {
    void engine.shutdown().finally(() => process.exit(0));
  });
}

// Execute when run directly as CLI entrypoint
const isDirect = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('mcpServer.js');
if (isDirect) {
  startStdioMcpServer();
}
