export type Severity = 'Critical' | 'High' | 'Medium' | 'Low' | 'Informational';

export type ExecutionMode = 'trusted_local' | 'isolated_sandbox';
export type SupportLevel = 'first_class' | 'detected_only';
export type CredentialStorageMode = 'os_vault' | 'session_only';

export type PipelineStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'interrupted';
export type StageStatus = 'pending' | 'running' | 'passed' | 'failed' | 'skipped' | 'cancelled';

export type DeploymentAttemptStatus =
  | 'queued'
  | 'running'
  | 'staging'
  | 'health_check'
  | 'gateway_switching'
  | 'activating'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'rolling_back'
  | 'rolled_back'
  | 'cancelled';

export interface ProjectConfiguration {
  projectId: string;
  executionMode: ExecutionMode;
  trustedScriptsApproved: boolean;
  deploymentPort: number | null;
  testDatabaseUrlRef: string | null;
  updatedAt: string;
}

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
  executionMode: ExecutionMode;
  config?: ProjectConfiguration | null;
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

export interface FrameworkSupportEntry {
  name: string;
  supportLevel: SupportLevel;
  detected: boolean;
  analyzed: boolean;
  note: string;
}

export interface ProjectAnalysis {
  analyzedAt: string;
  frameworks: string[];
  frameworkSupport: FrameworkSupportEntry[];
  primaryStackSupported: boolean;
  languages: string[];
  databases: string[];
  databaseIsolationSupport: Array<{
    database: string;
    strategy: 'isolated_sqlite_file' | 'external_test_db_required' | 'docker_optional';
    ready: boolean;
    note: string;
  }>;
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
  observedFact: string;
  aiHypothesis: string;
  description: string;
  reproductionSteps: string;
  rootCause: string;
  productionImpact: string;
  recommendedSolution: string;
  suggestedFix: string;
  verificationProcedure: string;
  repairPrompt?: string;
  status: 'open' | 'resolved';
  createdAt: string;
}

export interface PreviewHealth {
  projectId: string;
  running: boolean;
  executionMode: ExecutionMode;
  sandboxAvailable: boolean;
  startedAt?: string | null;
  frontendUrl?: string | null;
  backendUrl?: string | null;
  backendPid?: number | null;
  frontendPid?: number | null;
  frontendStatus: 'up' | 'down' | 'not_configured';
  backendStatus: 'up' | 'down' | 'not_configured';
  apiStatus: 'healthy' | 'degraded' | 'down' | 'unknown';
  databaseStatus: 'isolated_ready' | 'connected' | 'unconfigured_external' | 'error' | 'not_used';
  databaseNote: string;
  processStatus: 'running' | 'crashed' | 'stopped';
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
  backupPath?: string | null;
  originalChecksum?: string | null;
  postPatchChecksum?: string | null;
  status: 'proposed' | 'approved_applied' | 'reverted' | 'rejected' | 'failed';
  validationRunId?: string | null;
  createdAt: string;
  appliedAt?: string | null;
}

export interface DeploymentChangeSummary {
  projectId: string;
  baseReleaseId?: string | null;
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
  projectName: string;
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

export interface GatewayStatus {
  projectId: string;
  listening: boolean;
  gatewayPort: number | null;
  gatewayUrl: string | null;
  activeUpstreamPort: number | null;
  activeReleaseId: string | null;
  activeReleaseVersion: string | null;
}

export interface ReleaseRecord {
  id: string;
  projectId: string;
  attemptId: string;
  version: string;
  gitBranch?: string | null;
  gitCommit?: string | null;
  createdAt: string;
  artifactPath: string;
  artifactChecksum: string;
  target: string;
  port?: number | null;
  upstreamPort?: number | null;
  deployUrl?: string | null;
  gatewayUrl?: string | null;
  pid?: number | null;
  processCreationTime?: string | null;
  configFingerprint: string;
  migrationVersion: string;
  rollbackAvailable: boolean;
  healthStatus: 'healthy' | 'unhealthy' | 'stopped' | 'unknown';
  manifestJson: string;
}

export interface DeploymentAttemptRecord {
  id: string;
  projectId: string;
  releaseId?: string | null;
  version: string;
  gitBranch?: string | null;
  gitCommit?: string | null;
  status: DeploymentAttemptStatus;
  target: string;
  pipelineRunId?: string | null;
  previousActiveReleaseId?: string | null;
  artifactPath?: string | null;
  artifactChecksum?: string | null;
  candidatePort?: number | null;
  pid?: number | null;
  securitySummary: string;
  logs: string;
  errorMessage?: string | null;
  createdAt: string;
  completedAt?: string | null;
}

export interface DeploymentJournalEntry {
  id: string;
  attemptId: string;
  projectId: string;
  state: string;
  message: string;
  timestamp: string;
}

export interface ProjectDeploymentMemory {
  projectId: string;
  currentAttempt: DeploymentAttemptRecord | null;
  activeRelease: ReleaseRecord | null;
  lastSuccessfulRelease: ReleaseRecord | null;
  previousSuccessfulRelease: ReleaseRecord | null;
  activeDiffersFromLastSuccessful: boolean;
  rollbackAvailable: boolean;
  gateway: GatewayStatus;
  releases: ReleaseRecord[];
  attempts: DeploymentAttemptRecord[];
  journal: DeploymentJournalEntry[];
  recoveryNotices: string[];
}

export interface AiProviderConfig {
  id: string;
  provider: 'ollama' | 'openai' | 'gemini' | 'claude' | 'openai-compatible';
  model: string;
  endpoint: string;
  hasApiKey: boolean;
  credentialRef: string | null;
  storageMode: CredentialStorageMode;
  maskedApiKey: string;
  allowCodeSnippets: boolean;
  allowLogs: boolean;
  isActive: boolean;
  updatedAt: string;
}

export interface ScopedPermissionRecord {
  id: string;
  projectId: string | null;
  executionMode: ExecutionMode;
  executable: string | null;
  arguments: string | null;
  workingDir: string | null;
  operationType: string;
  actor: string;
  approved: boolean;
  scope: 'once' | 'session';
  expiresAt: string | null;
  status: 'approved' | 'denied' | 'expired';
  details: string;
  createdAt: string;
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
