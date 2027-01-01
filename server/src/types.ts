export type Severity = 'Critical' | 'High' | 'Medium' | 'Low' | 'Informational';

export type PipelineStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'interrupted';
export type StageStatus = 'pending' | 'running' | 'passed' | 'failed' | 'skipped' | 'cancelled';
export type DeploymentStatus = 'pending_approval' | 'deploying' | 'succeeded' | 'failed' | 'rolled_back' | 'cancelled' | 'interrupted';

export interface Project {
  id: string;
  name: string;
  sourceType: 'local' | 'github';
  localPath: string;
  repoUrl?: string | null;
  gitBranch?: string | null;
  gitCommit?: string | null;
  isGitRepo: boolean;
  frontendSubdir?: string | null;
  backendSubdir?: string | null;
  analysis?: ProjectAnalysis | null;
  createdAt: string;
  updatedAt: string;
}

export interface DetectedCommand {
  id: string;
  label: string;
  stageType: 'install' | 'lint' | 'typecheck' | 'build' | 'test' | 'start_backend' | 'start_frontend';
  command: string;
  args: string[];
  cwd: string;
  requiresApproval: boolean;
}

export interface MonorepoApp {
  name: string;
  relativePath: string;
  role: 'frontend' | 'backend' | 'fullstack' | 'library' | 'unknown';
  frameworks: string[];
}

export interface ProjectAnalysis {
  analyzedAt: string;
  frameworks: string[];
  languages: string[];
  databases: string[];
  packageManagers: string[];
  hasDocker: boolean;
  hasDockerCompose: boolean;
  existingCiConfigs: string[];
  entryPoints: string[];
  apiRoutes: Array<{ method: string; path: string; file: string }>;
  migrations: string[];
  envReferences: string[];
  envFilesPresent: string[];
  monorepoApps: MonorepoApp[];
  detectedCommands: DetectedCommand[];
  missingConfigurations: Array<{ severity: Severity; item: string; recommendation: string }>;
  architectureSummary: string;
  fileCount: number;
}

export interface PipelineStage {
  id: string;
  runId: string;
  name: string;
  stageType: string;
  status: StageStatus;
  commandDescription: string;
  startedAt?: string | null;
  endedAt?: string | null;
  durationMs?: number | null;
  exitCode?: number | null;
  outputSummary: string;
  logs: string;
  errorCount: number;
  warningCount: number;
  suggestedNextAction?: string | null;
}

export interface PipelineRun {
  id: string;
  projectId: string;
  status: PipelineStatus;
  trigger: 'manual' | 'mcp' | 'retest';
  gitBranch?: string | null;
  gitCommit?: string | null;
  startedAt: string;
  endedAt?: string | null;
  durationMs?: number | null;
  stages: PipelineStage[];
  summary: string;
}

export interface DiagnosticIssue {
  id: string;
  projectId: string;
  runId?: string | null;
  severity: Severity;
  category: string;
  filePath?: string | null;
  line?: number | null;
  symbol?: string | null;
  description: string;
  reproductionSteps: string;
  rootCause: string;
  productionImpact: string;
  recommendedSolution: string;
  suggestedFix: string;
  verificationProcedure: string;
  status: 'open' | 'resolved';
  createdAt: string;
}

export interface PreviewHealth {
  projectId: string;
  running: boolean;
  startedAt?: string | null;
  frontendUrl?: string | null;
  backendUrl?: string | null;
  frontendStatus: 'up' | 'down' | 'not_configured';
  backendStatus: 'up' | 'down' | 'not_configured';
  apiStatus: 'healthy' | 'degraded' | 'down' | 'unknown';
  databaseStatus: 'isolated_ready' | 'connected' | 'error' | 'not_used';
  isolatedDbPath?: string | null;
  checkedEndpoints: Array<{ url: string; status: number | null; ok: boolean; latencyMs: number; error?: string }>;
  runtimeErrors: Array<{ timestamp: string; source: 'frontend' | 'backend' | 'api' | 'database'; message: string }>;
  recentLogs: string[];
}

export interface FixProposal {
  id: string;
  projectId: string;
  issueId?: string | null;
  source: 'ai' | 'mcp' | 'heuristic';
  title: string;
  explanation: string;
  filePath: string;
  searchBlock: string;
  replaceBlock: string;
  status: 'proposed' | 'approved_applied' | 'rejected' | 'failed';
  validationRunId?: string | null;
  createdAt: string;
  appliedAt?: string | null;
}

export interface DeploymentChangeSummary {
  projectId: string;
  baseDeploymentId?: string | null;
  baseCommit?: string | null;
  currentCommit?: string | null;
  gitBranch?: string | null;
  addedFiles: string[];
  modifiedFiles: string[];
  deletedFiles: string[];
  dependencyChanges: { added: string[]; removed: string[]; updated: string[] };
  configChanges: string[];
  apiChanges: string[];
  migrationChanges: string[];
  commitLog: string[];
  diffsAvailable: boolean;
}

export interface DeploymentReview {
  projectId: string;
  version: string;
  target: string;
  changes: DeploymentChangeSummary;
  previewHealth: PreviewHealth;
  quality: {
    latestRunId?: string | null;
    buildPassed: boolean;
    testsPassed: boolean;
    securityPassed: boolean;
    criticalIssues: number;
    highIssues: number;
    productionReadiness: 'ready' | 'warning' | 'blocked';
    warnings: string[];
  };
  plan: {
    deploymentTarget: string;
    version: string;
    commitHash: string;
    artifactPathPreview: string;
    envStatus: string;
    migrationPlan: string;
    backupInfo: string;
    rollbackPlan: string;
    estimatedImpact: string;
    remainingRisks: string[];
  };
}

export interface DeploymentRecord {
  id: string;
  projectId: string;
  version: string;
  gitBranch?: string | null;
  gitCommit?: string | null;
  deployedAt: string;
  artifactPath: string;
  artifactChecksum: string;
  target: string;
  port?: number | null;
  deployUrl?: string | null;
  status: DeploymentStatus;
  previousSuccessfulDeploymentId?: string | null;
  pipelineRunId?: string | null;
  securitySummary: string;
  logs: string;
  configFingerprint: string;
  migrationVersion: string;
  rollbackAvailable: boolean;
  isCurrent: boolean;
  healthStatus?: 'healthy' | 'unhealthy' | 'stopped' | 'unknown';
  manifestJson: string;
}

export interface AiProviderConfig {
  id: string;
  provider: 'ollama' | 'openai' | 'gemini' | 'claude' | 'openai-compatible';
  model: string;
  endpoint: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  allowCodeSnippets: boolean;
  allowLogs: boolean;
  isActive: boolean;
  updatedAt: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  actor: 'user' | 'system' | 'mcp' | 'ai';
  action: string;
  projectId?: string | null;
  outcome: 'allowed' | 'denied' | 'succeeded' | 'failed';
  details: string;
}
