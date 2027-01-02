export type Severity = 'Critical' | 'High' | 'Medium' | 'Low' | 'Informational';

export type ExecutionMode = 'trusted_local' | 'isolated_sandbox';
export type NetworkMode = 'local' | 'strict_offline';
export type SupportLevel = 'first_class' | 'detected_only';
export type CapabilitySupportStatus =
  | 'FIRST_CLASS'
  | 'PARTIALLY_SUPPORTED'
  | 'DETECTED_ONLY'
  | 'UNAVAILABLE'
  | 'UNSUPPORTED';
export type CredentialStorageMode = 'os_vault' | 'session_only';

export type PipelineStatus =
  | 'queued'
  | 'running'
  | 'passed'
  | 'passed_with_gaps'
  | 'failed'
  | 'cancelled'
  | 'interrupted';
export type StageStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'not_applicable'
  | 'not_configured'
  | 'unavailable'
  | 'blocked'
  | 'cancelled';

export type BusinessDomain =
  | 'generic'
  | 'ecommerce'
  | 'crm'
  | 'erp'
  | 'education'
  | 'healthcare'
  | 'finance'
  | 'booking'
  | 'logistics'
  | 'saas'
  | 'inventory';

export type ApplicationArchitecture =
  | 'static_website'
  | 'frontend_spa'
  | 'fullstack_monolith'
  | 'backend_api'
  | 'graphql_api'
  | 'microservices'
  | 'background_worker'
  | 'scheduled_job'
  | 'cli'
  | 'library'
  | 'desktop'
  | 'mobile'
  | 'unknown';

export type DatabaseEngineType =
  | 'sqlite'
  | 'postgresql'
  | 'mysql'
  | 'mariadb'
  | 'mongodb'
  | 'redis'
  | 'mssql'
  | 'none'
  | 'unsupported';

export type VerificationDimensionStatus =
  | 'passed'
  | 'failed'
  | 'not_run'
  | 'unavailable'
  | 'blocked'
  | 'not_applicable'
  | 'not_configured'
  | 'incomplete';

export type DomainPackId =
  | 'generic'
  | 'ecommerce'
  | 'crm'
  | 'booking'
  | 'education'
  | 'inventory'
  | 'erp'
  | 'saas';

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
  networkMode?: NetworkMode;
  trustedScriptsApproved: boolean;
  disposableTestDbConfirmed?: boolean;
  deploymentPort: number | null;
  testDatabaseUrlRef: string | null;
  databaseRefs?: Record<string, string>;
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
  componentId?: string;
  adapterId?: string;
  label: string;
  stageType:
    | 'install'
    | 'format'
    | 'lint'
    | 'typecheck'
    | 'build'
    | 'test'
    | 'integration_test'
    | 'start_backend'
    | 'start_frontend'
    | 'start_worker'
    | 'start_static'
    | 'run_cli';
  command: string;
  args: string[];
  cwd: string;
  requiresApproval: boolean;
  requiredRuntime?: string;
  runtimeAvailable?: boolean;
  setupInstructions?: string;
}

export interface ToolchainProbeResult {
  name: string;
  available: boolean;
  version: string | null;
  executablePath: string | null;
  setupHint: string;
}

export interface ApplicationComponent {
  id: string;
  name: string;
  relativePath: string;
  kind: 'static' | 'frontend' | 'backend_api' | 'graphql_api' | 'fullstack' | 'worker' | 'scheduled_job' | 'cli' | 'library' | 'unknown';
  adapterId: string;
  languages: string[];
  frameworks: string[];
  packageManager: string | null;
  runtime: string | null;
  runtimeAvailable: boolean;
  supportStatus: CapabilitySupportStatus;
  capabilities: {
    build: CapabilitySupportStatus;
    test: CapabilitySupportStatus;
    lint: CapabilitySupportStatus;
    typecheck: CapabilitySupportStatus;
    preview: CapabilitySupportStatus;
    security: CapabilitySupportStatus;
    deploy: CapabilitySupportStatus;
  };
  databases: string[];
  entryPoints: string[];
  testFrameworks: string[];
  apiSpecFiles: string[];
  graphqlSchemas: string[];
  dependsOn: string[];
  notes: string[];
}

export interface TopologyEdge {
  from: string;
  to: string;
  relationship: 'calls_api' | 'uses_database' | 'publishes_queue' | 'serves_frontend' | 'depends_on';
  label: string;
}

export interface ApplicationProfile {
  profileVersion: number;
  projectId?: string;
  projectName: string;
  generatedAt: string;
  userEdited: boolean;
  businessDomain: {
    primary: BusinessDomain;
    confidence: number;
    evidence: string[];
    optionalPackSuggested: DomainPackId | null;
  };
  architecture: {
    primary: ApplicationArchitecture;
    secondary: ApplicationArchitecture[];
    confidence: number;
    summary: string;
  };
  languages: string[];
  frameworks: string[];
  runtimes: ToolchainProbeResult[];
  packageManagers: string[];
  buildTools: string[];
  components: ApplicationComponent[];
  topology: TopologyEdge[];
  databases: Array<{
    id: string;
    engine: DatabaseEngineType;
    displayName: string;
    detectedInComponents: string[];
    migrations: string[];
    envVarHint: string;
  }>;
  externalIntegrations: string[];
  testFrameworks: string[];
  apiSpecs: {
    openApiFiles: string[];
    graphqlFiles: string[];
    detectedRoutesCount: number;
  };
  deploymentConfigs: string[];
  supportCapabilities: Array<{
    ecosystem: string;
    adapterId: string;
    status: CapabilitySupportStatus;
    runtimeAvailable: boolean;
    limitations: string[];
  }>;
  missingConfigurations: Array<{ severity: Severity; item: string; recommendation: string }>;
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
  profile?: ApplicationProfile;
}

export interface PipelineStage {
  id: string;
  runId: string;
  componentId?: string | null;
  dependencies?: string[];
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
  gaps?: string[];
  dag?: Array<{ stageId: string; componentId: string | null; stageType: string; dependencies: string[] }>;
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

export type PreviewLifecycleState =
  | 'CREATED'
  | 'ANALYSING'
  | 'PROVISIONING'
  | 'BLOCKED'
  | 'READY'
  | 'RUNNING'
  | 'FAILED'
  | 'INTERRUPTED'
  | 'STOPPING'
  | 'CLEANUP_REQUIRED'
  | 'CLEANUP_FAILED'
  | 'DESTROYED'
  | 'RECOVERED';

export interface PreviewExclusionReport {
  includedCount: number;
  excludedFiles: Array<{ path: string; reason: string }>;
  suspectedSecrets: string[];
  suspectedDbFiles: string[];
  hardcodedProductionUrls: Array<{ file: string; line: number; match: string }>;
  snapshotChecksum: string;
}

export interface PreviewRoutingManifest {
  gatewayHost: string;
  gatewayPort: number;
  gatewayUrl: string;
  backendPrefixes: string[];
  frontendPort: number | null;
  backendPort: number | null;
  serviceRoutes?: Array<{ prefix: string; port: number; serviceName: string }>;
  hostOnlyCookiesEnforced: boolean;
}

export interface ManagedPreviewServiceSummary {
  id: string;
  componentId: string;
  name: string;
  kind: 'frontend' | 'backend_api' | 'static' | 'worker' | 'scheduled_job';
  command: string;
  port: number | null;
  url: string | null;
  routePrefix: string | null;
  pid: number | null;
  status: 'running' | 'crashed' | 'stopped' | 'exited_ok';
  healthy: boolean;
  recentLogs: string[];
}

export interface PreviewServiceAdapterStatus {
  service: 'payment' | 'email' | 'sms' | 'storage' | 'shipping' | 'webhooks' | 'analytics' | 'auth' | 'queue';
  detected: boolean;
  mode: 'sandbox' | 'local_capture' | 'temporary_local' | 'test_mode' | 'blocked' | 'not_used';
  endpoint?: string | null;
  capturedCount: number;
  note: string;
}

export interface PreviewEnvironmentManifest {
  sessionId: string;
  projectId: string;
  projectName: string;
  sourceRevision: string;
  executionMode: ExecutionMode;
  workspaceDir: string;
  storageDir: string;
  gatewayPort: number | null;
  gatewayUrl: string | null;
  frontendPort: number | null;
  backendPort: number | null;
  sandboxPort: number | null;
  database: {
    detected: string[];
    adapter: 'sqlite' | 'postgresql' | 'mysql' | 'mongodb' | 'redis' | 'none' | 'unsupported';
    isolated: boolean;
    isolatedDbPath: string | null;
    migrationsApplied: string[];
    sessions?: DatabaseSessionRecord[];
    note: string;
  };
  externalServices: PreviewServiceAdapterStatus[];
  envKeysInjected: string[];
  excludedProductionSecrets: boolean;
  egressPolicy: 'sandbox_allowlist_enforced' | 'trusted_local_advisory';
  allowedDestinations: string[];
  cleanupPolicy: 'auto_destroy_on_stop' | 'preserve_diagnostic_snapshot';
  createdAt: string;
}

export interface PreviewReadinessReport {
  projectId: string;
  readyToLaunch: boolean;
  blockedReason: string | null;
  executionMode: ExecutionMode;
  sandboxAvailable: boolean;
  databaseIsolation: {
    status: 'isolated_ready' | 'isolation_verified' | 'connection_configured' | 'not_configured' | 'no_database';
    databases: string[];
    adapter: string;
    sessions?: DatabaseSessionRecord[];
    message: string;
  };
  externalServices: PreviewServiceAdapterStatus[];
  warnings: string[];
  safetyChecks: Array<{ check: string; status: 'pass' | 'warn' | 'block'; detail: string }>;
}

export interface PreviewCapturedEvent {
  id: string;
  type: 'payment' | 'email' | 'sms' | 'shipping' | 'webhook';
  timestamp: string;
  summary: string;
  payload: Record<string, unknown>;
}

export interface PreviewDataInspectorSnapshot {
  sessionId: string | null;
  projectId: string;
  active: boolean;
  databaseType: string;
  isolatedDbPath: string | null;
  originalDatabaseUntouched: boolean;
  tables: Array<{ name: string; rowCount: number; sampleRows: Array<Record<string, unknown>> }>;
  capturedEvents: {
    payments: PreviewCapturedEvent[];
    emails: PreviewCapturedEvent[];
    sms: PreviewCapturedEvent[];
    shipments: PreviewCapturedEvent[];
    webhooks: PreviewCapturedEvent[];
  };
  temporaryFilesCount: number;
  safetySummary: {
    realPaymentPerformed: false;
    realEmailSent: false;
    realSmsSent: false;
    realShipmentCreated: false;
    originalDatabaseProtected: boolean;
  };
}

export interface PreviewCleanupResult {
  sessionId: string;
  processesStopped: boolean;
  gatewayStopped: boolean;
  sandboxStopped: boolean;
  databaseRemoved: boolean;
  workspaceRemoved: boolean;
  storageRemoved: boolean;
  cleanedAt: string;
  summary: string;
}

export interface PreviewHealth {
  projectId: string;
  sessionId?: string | null;
  lifecycleState?: PreviewLifecycleState;
  running: boolean;
  safetyBanner?: string;
  executionMode: ExecutionMode;
  sandboxAvailable: boolean;
  startedAt?: string | null;
  previewUrl?: string | null;
  frontendUrl?: string | null;
  backendUrl?: string | null;
  sandboxUrl?: string | null;
  healthEndpoint?: string | null;
  backendPid?: number | null;
  frontendPid?: number | null;
  frontendStatus: 'up' | 'down' | 'not_configured';
  backendStatus: 'up' | 'down' | 'not_configured';
  apiStatus: 'healthy' | 'degraded' | 'down' | 'unknown';
  databaseStatus: 'isolated_ready' | 'connected' | 'unconfigured_external' | 'error' | 'not_used';
  databaseNote: string;
  migrationsApplied?: string[];
  processStatus: 'running' | 'crashed' | 'stopped';
  isolatedDbPath?: string | null;
  workspaceDir?: string | null;
  externalServices?: PreviewServiceAdapterStatus[];
  manifest?: PreviewEnvironmentManifest | null;
  services?: ManagedPreviewServiceSummary[];
  cleanupStatus?: 'active' | 'cleaned' | 'pending' | 'none';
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

export interface BrowserScreenshotRecord {
  id: string;
  label: string;
  viewport: 'desktop' | 'mobile';
  url: string;
  fileName: string;
  filePath: string;
  byteSize: number;
  sha256: string;
  visualChangedFromPrevious: boolean | null;
  previousScreenshotSha256: string | null;
  capturedAt: string;
}

export interface BrowserFlowStepResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
  durationMs: number;
}

export interface BrowserTestReport {
  id: string;
  projectId: string;
  previewSessionId: string | null;
  targetUrl: string;
  browserEngine: string;
  status: 'passed' | 'failed' | 'unavailable';
  startedAt: string;
  endedAt: string;
  durationMs: number;
  pagesVisited: string[];
  consoleErrors: Array<{ type: string; text: string; url: string }>;
  pageExceptions: string[];
  failedNetworkRequests: Array<{ url: string; method: string; status: number | null; failureText: string }>;
  brokenImages: Array<{ src: string; alt: string; pageUrl: string }>;
  responsiveChecks: Array<{ viewport: 'desktop' | 'mobile'; width: number; height: number; horizontalOverflow: boolean; ok: boolean }>;
  interactiveSteps: BrowserFlowStepResult[];
  screenshots: BrowserScreenshotRecord[];
  summary: string;
  untestedCapabilities: string[];
}

export interface ProjectHealthReadinessReport {
  projectId: string;
  projectName: string;
  generatedAt: string;
  overallStatus: 'ready' | 'partial' | 'needs_attention';
  plainLanguageSummary: string;
  items: Array<{
    component: string;
    status: 'Ready' | 'Connected' | 'Unavailable' | 'Not Installed' | 'Not Configured' | 'Warning';
    detail: string;
  }>;
  beginnerRecommendations: string[];
}

export type DatabaseIsolationLifecycleStatus =
  | 'detected'
  | 'connection_configured'
  | 'isolation_verified'
  | 'isolated_ready'
  | 'provisioned'
  | 'read_write_tested'
  | 'not_configured'
  | 'blocked'
  | 'unavailable'
  | 'no_database';

export interface DatabaseSessionRecord {
  id: string;
  engine: DatabaseEngineType;
  displayName: string;
  isolated: boolean;
  isolationVerified: boolean;
  provisioningStrategy:
    | 'disposable_sqlite'
    | 'docker_disposable_container'
    | 'external_loopback_unverified'
    | 'unconfigured'
    | 'blocked';
  status: DatabaseIsolationLifecycleStatus;
  envVarName: string;
  isolatedDbPath: string | null;
  disposableContainerId?: string | null;
  hostLabel: string | null;
  migrationsApplied: string[];
  readWriteVerified: boolean;
  isolationEvidence: string;
  message: string;
}

export interface SecurityScannerResult {
  scannerId: string;
  ecosystem: string;
  status: 'passed' | 'failed' | 'unavailable' | 'not_applicable' | 'incomplete';
  offlineCompatible: boolean;
  cacheFreshness: 'fresh' | 'stale' | 'empty' | 'live' | 'not_applicable';
  vulnerabilityCount: number | null;
  criticalCount: number;
  highCount: number;
  findings: Array<{
    severity: Severity;
    rule: string;
    target: string;
    message: string;
    suggestedFix: string;
  }>;
  summary: string;
}

export interface SecurityScanReport {
  scannedAt: string;
  networkMode: NetworkMode;
  overallStatus: 'passed' | 'passed_with_gaps' | 'failed' | 'incomplete';
  coverageStatus: 'complete' | 'incomplete' | 'unavailable';
  scanners: SecurityScannerResult[];
  secretFindingsCount: number;
  configFindingsCount: number;
  knownVulnerabilityCount: number | null;
  gaps: string[];
  summary: string;
}

export interface ApplicationTestCheck {
  id: string;
  category: 'api' | 'database' | 'worker' | 'frontend' | 'static' | 'contract';
  name: string;
  status: VerificationDimensionStatus;
  durationMs: number;
  evidence: string;
  target?: string;
}

export interface ApplicationTestReport {
  id: string;
  projectId: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  overallStatus: 'passed' | 'passed_with_gaps' | 'failed' | 'not_applicable';
  checks: ApplicationTestCheck[];
  summary: string;
}

export interface WorkflowStep {
  id: string;
  kind: 'http_request' | 'browser_navigate' | 'browser_fill' | 'browser_click' | 'browser_assert_text' | 'assert_status';
  label: string;
  method?: string;
  path?: string;
  selector?: string;
  value?: string;
  expectedStatus?: number;
  expectedText?: string;
  body?: Record<string, unknown>;
}

export interface WorkflowDefinition {
  id: string;
  projectId: string | null;
  domainPack: DomainPackId;
  name: string;
  description: string;
  preconditions: string[];
  steps: WorkflowStep[];
  expectedResults: string[];
  cleanupProcedure: string;
  riskLevel: 'low' | 'medium' | 'high';
  mandatory: boolean;
  approved: boolean;
  proposedByAi: boolean;
  createdAt: string;
}

export interface WorkflowExecutionResult {
  id: string;
  workflowId: string;
  workflowName: string;
  domainPack: DomainPackId;
  status: VerificationDimensionStatus;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  stepResults: Array<{
    stepId: string;
    label: string;
    status: 'passed' | 'failed' | 'skipped' | 'unavailable' | 'not_applicable';
    detail: string;
    durationMs: number;
  }>;
  evidence: string[];
  summary: string;
}

export interface QualityVerificationBreakdown {
  build: VerificationDimensionStatus;
  unitTests: VerificationDimensionStatus;
  security: VerificationDimensionStatus;
  preview: VerificationDimensionStatus;
  browserTests: VerificationDimensionStatus;
  apiTests: VerificationDimensionStatus;
  databaseTests: VerificationDimensionStatus;
  workflows: VerificationDimensionStatus;
}

export interface QualityAgentRun {
  id: string;
  projectId: string;
  status: 'passed' | 'passed_with_gaps' | 'issues_found' | 'failed';
  startedAt: string;
  endedAt: string;
  durationMs: number;
  verificationBreakdown?: QualityVerificationBreakdown;
  healthReadiness: ProjectHealthReadinessReport;
  pipelineRunId: string | null;
  pipelineStatus: string;
  previewUrl: string | null;
  previewRunning: boolean;
  browserReport: BrowserTestReport | null;
  applicationTestReport?: ApplicationTestReport | null;
  workflowResults?: WorkflowExecutionResult[];
  securityReport?: SecurityScanReport | null;
  issuesDetectedCount: number;
  plainLanguageSummary: string;
  untestedWorkflows: string[];
  nextRecommendedAction: string;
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

export interface VersionCommitInfo {
  ref: string;
  branch: string | null;
  commit: string;
  shortCommit: string;
  subject: string;
  authorDate: string;
  verified: boolean;
  verifiedAt?: string | null;
  verificationSummary?: string | null;
}

export type VersionVerificationVerdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_RUN';

export interface VersionVerificationResult {
  targetRef: string;
  commit: string;
  verdict: VersionVerificationVerdict;
  passed: boolean;
  buildStatus: 'PASS' | 'FAIL' | 'NOT_CONFIGURED' | 'BLOCKED' | 'NOT_RUN';
  testStatus: 'PASS' | 'FAIL' | 'NOT_CONFIGURED' | 'BLOCKED' | 'NOT_RUN';
  executionModeUsed: ExecutionMode;
  dependencyIsolation: 'no_dependencies' | 'isolated_lockfile' | 'isolated_install' | 'skipped_blocked' | 'failed';
  warnings: string[];
  durationMs: number;
  summary: string;
  logs: string;
}

export interface VersionSwitchRecord {
  id: string;
  projectId: string;
  actor: 'user' | 'system' | 'mcp';
  action: 'switch_to_stable' | 'switch_to_current' | 'switch_to_commit' | 'promote_to_stable' | 'checkpoint' | 'undo' | 'emergency_recovery';
  fromBranch: string | null;
  fromCommit: string;
  toBranch: string | null;
  toCommit: string;
  checkpointRef: string | null;
  checkpointPatchPath: string | null;
  checkpointStashRef?: string | null;
  verificationStatus: 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_RUN' | 'passed' | 'failed' | 'skipped';
  verificationSummary: string;
  outcome: 'succeeded' | 'failed' | 'blocked';
  reason: string;
  createdAt: string;
}

export interface VersionComparisonSummary {
  baseRef: string;
  headRef: string;
  commitsAhead: number;
  commitsBehind: number;
  filesChanged: number;
  insertions: number;
  deletions: number;
  changedFiles: Array<{ path: string; status: string }>;
}

export interface ProjectVersionOverview {
  projectId: string;
  projectName: string;
  repoPath: string;
  isGitRepo: boolean;
  dockerAvailable: boolean;
  activeState: 'old_stable' | 'current_dev' | 'custom';
  currentBranch: string | null;
  currentCommit: string | null;
  currentShortCommit: string | null;
  currentSubject: string | null;
  hasUncommittedChanges: boolean;
  dirtyFiles: string[];
  stableState: VersionCommitInfo | null;
  currentDevState: VersionCommitInfo | null;
  branches: Array<{ name: string; commit: string; isCurrent: boolean }>;
  recoveryTags: Array<{ name: string; commit: string; subject: string; date: string }>;
  recentCommits: Array<{ commit: string; shortCommit: string; subject: string; date: string }>;
  comparison: VersionComparisonSummary | null;
  canUndo: boolean;
  previousActive: { branch: string | null; commit: string } | null;
  switchHistory: VersionSwitchRecord[];
  dataProtectionNote: string;
}
