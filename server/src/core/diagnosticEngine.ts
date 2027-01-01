import crypto from 'node:crypto';
import type { DiagnosticIssue, PipelineStage, Severity } from '../types.js';
import type { VibeDatabase } from '../db/database.js';
import type { SecretFinding, SecurityEngine } from '../security/securityEngine.js';

export class DiagnosticEngine {
  constructor(
    private readonly db: VibeDatabase,
    private readonly security: SecurityEngine
  ) {}

  public listIssues(projectId: string, onlyOpen = false): DiagnosticIssue[] {
    const sql = onlyOpen
      ? "SELECT * FROM issues WHERE project_id = ? AND status = 'open' ORDER BY created_at DESC"
      : 'SELECT * FROM issues WHERE project_id = ? ORDER BY created_at DESC';
    const rows = this.db.db.prepare(sql).all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  public listAllOpenIssues(): DiagnosticIssue[] {
    const rows = this.db.db
      .prepare("SELECT * FROM issues WHERE status = 'open' ORDER BY created_at DESC LIMIT 100")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  private mapRow(r: Record<string, unknown>): DiagnosticIssue {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      runId: r.run_id ? String(r.run_id) : null,
      severity: r.severity as Severity,
      category: String(r.category),
      filePath: r.file_path ? String(r.file_path) : null,
      line: r.line_num != null ? Number(r.line_num) : null,
      symbol: r.symbol ? String(r.symbol) : null,
      description: String(r.description),
      reproductionSteps: String(r.reproduction_steps),
      rootCause: String(r.root_cause),
      productionImpact: String(r.production_impact),
      recommendedSolution: String(r.recommended_solution),
      suggestedFix: String(r.suggested_fix),
      verificationProcedure: String(r.verification_procedure),
      status: r.status as 'open' | 'resolved',
      createdAt: String(r.created_at),
    };
  }

  public resolveOpenIssuesForProject(projectId: string, category?: string): void {
    if (category) {
      this.db.db
        .prepare("UPDATE issues SET status = 'resolved' WHERE project_id = ? AND category = ? AND status = 'open'")
        .run(projectId, category);
    } else {
      this.db.db
        .prepare("UPDATE issues SET status = 'resolved' WHERE project_id = ? AND status = 'open'")
        .run(projectId);
    }
  }

  public recordIssue(issue: Omit<DiagnosticIssue, 'id' | 'createdAt' | 'status'>): DiagnosticIssue {
    const id = `ISS-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const createdAt = new Date().toISOString();
    const maskedDesc = this.security.maskSecrets(issue.description);
    const maskedRoot = this.security.maskSecrets(issue.rootCause);
    const maskedFix = this.security.maskSecrets(issue.suggestedFix);

    this.db.db
      .prepare(
        `INSERT INTO issues (id, project_id, run_id, severity, category, file_path, line_num, symbol,
          description, reproduction_steps, root_cause, production_impact, recommended_solution,
          suggested_fix, verification_procedure, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
      )
      .run(
        id,
        issue.projectId,
        issue.runId ?? null,
        issue.severity,
        issue.category,
        issue.filePath ?? null,
        issue.line ?? null,
        issue.symbol ?? null,
        maskedDesc,
        issue.reproductionSteps,
        maskedRoot,
        issue.productionImpact,
        issue.recommendedSolution,
        maskedFix,
        issue.verificationProcedure,
        createdAt
      );

    return {
      ...issue,
      id,
      description: maskedDesc,
      rootCause: maskedRoot,
      suggestedFix: maskedFix,
      status: 'open',
      createdAt,
    };
  }

  /**
   * Parses actual stdout/stderr from a failed pipeline stage into structured, actionable issues.
   * Never fabricates issues when a stage succeeded.
   */
  public diagnoseFailedStage(projectId: string, runId: string, stage: PipelineStage): DiagnosticIssue[] {
    if (stage.status !== 'failed') return [];
    const logs = this.security.maskSecrets(stage.logs || '');
    const created: DiagnosticIssue[] = [];

    // 1. Parse TypeScript errors: path/to/file.ts(12,5): error TS2322: ...
    const tsRegex = /([^\s(]+\.(?:ts|tsx|js|jsx))\((\d+),\d+\):\s*error\s+(TS\d+):\s*(.+)/g;
    let m: RegExpExecArray | null;
    while ((m = tsRegex.exec(logs)) !== null && created.length < 8) {
      created.push(
        this.recordIssue({
          projectId,
          runId,
          severity: 'High',
          category: 'TypeScript Compilation Error',
          filePath: m[1],
          line: Number(m[2]),
          symbol: m[3],
          description: `${m[3]}: ${m[4].trim()}`,
          reproductionSteps: `Run "${stage.commandDescription}" inside the project directory.`,
          rootCause: `Type mismatch or invalid symbol reported by the TypeScript compiler at ${m[1]}:${m[2]}.`,
          productionImpact: 'Application cannot compile into a deployable build artifact.',
          recommendedSolution: `Update ${m[1]} near line ${m[2]} to satisfy ${m[3]} (${m[4].trim()}).`,
          suggestedFix: `Inspect line ${m[2]} in ${m[1]} and align types/imports with expected signatures.`,
          verificationProcedure: `Re-run "${stage.commandDescription}" and confirm zero compiler errors.`,
        })
      );
    }

    // 2. Parse Node / JS stack frames or test assertion failures
    if (created.length === 0) {
      const fileLineMatch =
        logs.match(/([A-Za-z0-9_./\\-]+\.(?:js|mjs|cjs|ts|tsx|py|rs|go)):(\d+)(?::\d+)?/) ||
        logs.match(/at\s+.*?\(([^():]+\.(?:js|mjs|ts|tsx)):(\d+):\d+\)/);

      const assertionMatch =
        logs.match(/(AssertionError[^\n]*|ERR_ASSERTION[^\n]*|Expected[^\n]*|FAIL\s+[^\n]*|not ok\s+\d+[^\n]*|Error:\s+[^\n]*)/i);

      const category =
        stage.stageType === 'test'
          ? 'Test Failure'
          : stage.stageType === 'build'
          ? 'Build Error'
          : stage.stageType === 'lint'
          ? 'Lint Error'
          : 'Pipeline Stage Failure';

      const severity: Severity = stage.stageType === 'build' || stage.stageType === 'test' ? 'High' : 'Medium';
      const detail = assertionMatch
        ? assertionMatch[1].trim()
        : logs
            .split(/\r?\n/)
            .filter((l) => l.trim().length > 0)
            .slice(-6)
            .join(' | ');

      created.push(
        this.recordIssue({
          projectId,
          runId,
          severity,
          category,
          filePath: fileLineMatch ? fileLineMatch[1].replace(/\\/g, '/') : null,
          line: fileLineMatch ? Number(fileLineMatch[2]) : null,
          symbol: null,
          description: `${stage.name} failed (exit code ${stage.exitCode ?? 'unknown'}): ${detail.slice(0, 280)}`,
          reproductionSteps: `Execute "${stage.commandDescription}" in the connected project.`,
          rootCause: `Command exited with non-zero status ${stage.exitCode ?? 'unknown'}. Observed output: ${detail.slice(0, 400)}`,
          productionImpact:
            stage.stageType === 'test'
              ? 'Broken application behavior or regression may reach users if deployed.'
              : 'Build or verification pipeline cannot produce a verified release.',
          recommendedSolution: fileLineMatch
            ? `Inspect ${fileLineMatch[1]} around line ${fileLineMatch[2]} to fix the failing assertion or error.`
            : `Review the "${stage.name}" logs and resolve the root error before deploying.`,
          suggestedFix: fileLineMatch
            ? `Fix the defect referenced at ${fileLineMatch[1]}:${fileLineMatch[2]} so "${stage.commandDescription}" passes.`
            : `Resolve the error reported in "${stage.name}" and re-run the pipeline.`,
          verificationProcedure: `Run VibeCI pipeline again and verify "${stage.name}" exits with code 0.`,
        })
      );
    }

    return created;
  }

  public recordSecretFindings(projectId: string, runId: string | null, findings: SecretFinding[]): DiagnosticIssue[] {
    return findings.slice(0, 20).map((f) =>
      this.recordIssue({
        projectId,
        runId,
        severity: f.severity,
        category: 'Exposed Secret',
        filePath: f.filePath,
        line: f.line,
        symbol: f.rule,
        description: `Potential ${f.rule} detected in ${f.filePath}:${f.line}`,
        reproductionSteps: `Run VibeCI Security Scan on ${f.filePath}.`,
        rootCause: `Sensitive credential pattern matched line ${f.line} (value redacted: ${f.snippet}).`,
        productionImpact: 'Committed secrets can compromise APIs, databases, and third-party accounts.',
        recommendedSolution: 'Remove the hardcoded secret, move it to a local environment variable or secret vault, and rotate the exposed credential.',
        suggestedFix: `Replace the hardcoded value in ${f.filePath}:${f.line} with process.env.<SECRET_NAME> and add .env to .gitignore.`,
        verificationProcedure: 'Re-run VibeCI Security Scan and confirm 0 exposed secret findings.',
      })
    );
  }

  public recordRuntimeIssue(params: {
    projectId: string;
    source: 'frontend' | 'backend' | 'api' | 'database';
    message: string;
    endpoint?: string;
  }): DiagnosticIssue {
    const categoryMap = {
      frontend: 'Frontend Runtime Error',
      backend: 'Backend Runtime Error',
      api: 'API Integration Error',
      database: 'Database Connectivity Error',
    };
    return this.recordIssue({
      projectId: params.projectId,
      runId: null,
      severity: params.source === 'database' || params.source === 'backend' ? 'Critical' : 'High',
      category: categoryMap[params.source],
      filePath: params.endpoint ?? null,
      line: null,
      symbol: null,
      description: params.message.slice(0, 300),
      reproductionSteps: `Start Live Preview in VibeCI and inspect ${params.endpoint ?? params.source}.`,
      rootCause: `Live application preview observed a ${params.source} failure: ${params.message.slice(0, 350)}`,
      productionImpact: 'Users will encounter runtime failures or broken pages in production.',
      recommendedSolution: `Inspect the ${params.source} handler/logs and fix the failing route or database operation.`,
      suggestedFix: `Repair the ${params.source} error reported during Live Preview health checks.`,
      verificationProcedure: 'Restart Live Preview and confirm all Frontend, Backend, API, and DB health checks pass.',
    });
  }
}
