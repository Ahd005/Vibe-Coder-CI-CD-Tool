import crypto from 'node:crypto';
import type { DiagnosticIssue, PipelineStage, Severity } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { SecretFinding, SecurityEngine } from '../security/securityEngine.js';

export class DiagnosticEngine {
  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine
  ) {}

  public buildIssueRepairPrompt(issue: DiagnosticIssue, frameworks: string[] = []): string {
    const stack = frameworks.length ? frameworks.join(' and ') : 'Node.js';
    const location = issue.filePath ? `${issue.filePath}${issue.line ? `:${issue.line}` : ''}` : 'See diagnostic output';
    return this.security.maskSecrets(
      [
        `You are debugging my ${stack} application.`,
        '',
        `=== OBSERVED FACTS (verified CI/CD evidence) ===`,
        `Issue: [${issue.severity}] ${issue.id} (${issue.category})`,
        `Affected file / location: ${location}`,
        ...(issue.symbol ? [`Symbol / Code: ${issue.symbol}`] : []),
        `Actual masked error: ${issue.observedFact || issue.description}`,
        `Reproduction: ${issue.reproductionSteps}`,
        '',
        `=== PROBABLE ROOT CAUSE (hypothesis, verify before editing) ===`,
        issue.aiHypothesis || issue.rootCause,
        '',
        `=== SUGGESTED MINIMAL FIX ===`,
        issue.recommendedSolution,
        '',
        `=== INSTRUCTIONS & ACCEPTANCE CRITERIA ===`,
        `- Make the smallest safe correction.`,
        `- Do not rewrite unrelated project files or remove existing application functionality.`,
        `- Do not introduce hardcoded secrets or credentials.`,
        `- Explain the files you intend to modify.`,
        `- Verification command: ${issue.verificationProcedure}`,
        `- Acceptance criteria: verification command exits with code 0 and introduces zero new errors.`,
      ].join('\n')
    );
  }

  public async listIssues(projectId: string, onlyOpen = false, frameworks: string[] = []): Promise<DiagnosticIssue[]> {
    const sql = onlyOpen
      ? "SELECT * FROM issues WHERE project_id = ? AND status = 'open' ORDER BY created_at DESC"
      : 'SELECT * FROM issues WHERE project_id = ? ORDER BY created_at DESC';
    const rows = await this.repo.all(sql, [projectId]);
    return rows.map((r) => {
      const iss = this.mapRow(r);
      iss.repairPrompt = this.buildIssueRepairPrompt(iss, frameworks);
      return iss;
    });
  }

  public async listAllOpenIssues(): Promise<DiagnosticIssue[]> {
    const rows = await this.repo.all("SELECT * FROM issues WHERE status = 'open' ORDER BY created_at DESC LIMIT 100");
    return rows.map((r) => {
      const iss = this.mapRow(r);
      iss.repairPrompt = this.buildIssueRepairPrompt(iss);
      return iss;
    });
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
      observedFact: String(r.observed_fact || r.description || ''),
      aiHypothesis: String(r.ai_hypothesis || r.root_cause || ''),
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

  public async resolveOpenIssuesForProject(projectId: string, category?: string): Promise<void> {
    if (category) {
      await this.repo.run(
        "UPDATE issues SET status = 'resolved' WHERE project_id = ? AND category = ? AND status = 'open'",
        [projectId, category]
      );
    } else {
      await this.repo.run("UPDATE issues SET status = 'resolved' WHERE project_id = ? AND status = 'open'", [projectId]);
    }
  }

  public async recordIssue(issue: Omit<DiagnosticIssue, 'id' | 'createdAt' | 'status' | 'repairPrompt'>): Promise<DiagnosticIssue> {
    const id = `ISS-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const createdAt = new Date().toISOString();
    const maskedFact = this.security.maskSecrets(issue.observedFact);
    const maskedHyp = this.security.maskSecrets(issue.aiHypothesis);
    const maskedDesc = this.security.maskSecrets(issue.description);
    const maskedRoot = this.security.maskSecrets(issue.rootCause);
    const maskedFix = this.security.maskSecrets(issue.suggestedFix);

    await this.repo.run(
      `INSERT INTO issues (id, project_id, run_id, severity, category, file_path, line_num, symbol,
        observed_fact, ai_hypothesis, description, reproduction_steps, root_cause, production_impact,
        recommended_solution, suggested_fix, verification_procedure, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      [
        id,
        issue.projectId,
        issue.runId ?? null,
        issue.severity,
        issue.category,
        issue.filePath ?? null,
        issue.line ?? null,
        issue.symbol ?? null,
        maskedFact,
        maskedHyp,
        maskedDesc,
        issue.reproductionSteps,
        maskedRoot,
        issue.productionImpact,
        issue.recommendedSolution,
        maskedFix,
        issue.verificationProcedure,
        createdAt,
      ]
    );

    const created: DiagnosticIssue = {
      ...issue,
      id,
      observedFact: maskedFact,
      aiHypothesis: maskedHyp,
      description: maskedDesc,
      rootCause: maskedRoot,
      suggestedFix: maskedFix,
      status: 'open',
      createdAt,
    };
    created.repairPrompt = this.buildIssueRepairPrompt(created);
    return created;
  }

  public async diagnoseFailedStage(projectId: string, runId: string, stage: PipelineStage): Promise<DiagnosticIssue[]> {
    if (stage.status !== 'failed') return [];
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
    const logs = stripAnsi(this.security.maskSecrets(stage.logs || ''));
    const created: DiagnosticIssue[] = [];

    const tsRegex = /([^\s(]+\.(?:ts|tsx|js|jsx))\((\d+),\d+\):\s*error\s+(TS\d+):\s*(.+)/g;
    let m: RegExpExecArray | null;
    while ((m = tsRegex.exec(logs)) !== null && created.length < 8) {
      const hyp = `Compiler diagnostic ${m[3]} at ${m[1]}:${m[2]} suggests a type signature or import mismatch.`;
      created.push(
        await this.recordIssue({
          projectId,
          runId,
          severity: 'High',
          category: 'TypeScript Compilation Error',
          filePath: m[1],
          line: Number(m[2]),
          symbol: m[3],
          observedFact: `${m[1]}(${m[2]}): error ${m[3]}: ${m[4].trim()}`,
          aiHypothesis: hyp,
          description: `${m[3]}: ${m[4].trim()}`,
          reproductionSteps: `Run "${stage.commandDescription}" inside the project directory.`,
          rootCause: hyp,
          productionImpact: 'Application cannot compile into a deployable build artifact.',
          recommendedSolution: `Update ${m[1]} near line ${m[2]} to satisfy ${m[3]} (${m[4].trim()}).`,
          suggestedFix: `Inspect line ${m[2]} in ${m[1]} and align types/imports with expected signatures.`,
          verificationProcedure: `Run "${stage.commandDescription}" and confirm exit code 0.`,
        })
      );
    }

    if (created.length === 0) {
      const fileLineMatch =
        logs.match(/([A-Za-z0-9_./\\-]+\.(?:js|mjs|cjs|ts|tsx|jsx)):(\d+)(?::\d+)?/) ||
        logs.match(/at\s+.*?\(([^():]+\.(?:js|mjs|ts|tsx|jsx)):(\d+):\d+\)/);

      const assertionMatch = logs.match(
        /(AssertionError[^\n]*|ERR_ASSERTION[^\n]*|Expected[^\n]*|FAIL\s+[^\n]*|not ok\s+\d+[^\n]*|Error:\s+[^\n]*)/i
      );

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

      const hyp = `Hypothesis (verify before editing): failing check or logic bug near ${fileLineMatch ? `${fileLineMatch[1]}:${fileLineMatch[2]}` : stage.name}.`;
      created.push(
        await this.recordIssue({
          projectId,
          runId,
          severity,
          category,
          filePath: fileLineMatch ? fileLineMatch[1].replace(/\\/g, '/') : null,
          line: fileLineMatch ? Number(fileLineMatch[2]) : null,
          symbol: null,
          observedFact: `Command "${stage.commandDescription}" exited with code ${stage.exitCode ?? 'unknown'}. Observed output: ${detail.slice(0, 320)}`,
          aiHypothesis: hyp,
          description: `${stage.name} failed (exit code ${stage.exitCode ?? 'unknown'}): ${detail.slice(0, 260)}`,
          reproductionSteps: `Execute "${stage.commandDescription}" in the connected project.`,
          rootCause: hyp,
          productionImpact:
            stage.stageType === 'test'
              ? 'Broken application behavior or regression may reach users if deployed.'
              : 'Build or verification pipeline cannot produce a verified release.',
          recommendedSolution: fileLineMatch
            ? `Inspect ${fileLineMatch[1]} around line ${fileLineMatch[2]} to fix the failing assertion or error.`
            : `Review the "${stage.name}" logs and resolve the root error before deploying.`,
          suggestedFix: fileLineMatch
            ? `Fix the defect referenced at ${fileLineMatch[1]}:${fileLineMatch[2]} so "${stage.commandDescription}" exits with code 0.`
            : `Resolve the error reported in "${stage.name}" and re-run the pipeline.`,
          verificationProcedure: `Run "${stage.commandDescription}" and confirm exit code 0.`,
        })
      );
    }

    return created;
  }

  public async recordSecretFindings(projectId: string, runId: string | null, findings: SecretFinding[]): Promise<DiagnosticIssue[]> {
    const out: DiagnosticIssue[] = [];
    for (const f of findings.slice(0, 20)) {
      const hyp = `Hardcoded credential pattern at ${f.filePath}:${f.line} appears to expose a secret in source code.`;
      out.push(
        await this.recordIssue({
          projectId,
          runId,
          severity: f.severity,
          category: 'Exposed Secret',
          filePath: f.filePath,
          line: f.line,
          symbol: f.rule,
          observedFact: `Secret scanner matched rule "${f.rule}" at ${f.filePath}:${f.line} (${f.snippet})`,
          aiHypothesis: hyp,
          description: `Potential ${f.rule} detected in ${f.filePath}:${f.line}`,
          reproductionSteps: `Run VibeCI Security Scan on ${f.filePath}.`,
          rootCause: hyp,
          productionImpact: 'Committed secrets can compromise APIs, databases, and third-party accounts.',
          recommendedSolution: 'Remove the hardcoded secret, move it to a local environment variable or OS credential store, and rotate the exposed credential.',
          suggestedFix: `Replace the hardcoded value in ${f.filePath}:${f.line} with process.env.<SECRET_NAME> and ensure .env is in .gitignore.`,
          verificationProcedure: 'Re-run VibeCI Security Scan and confirm 0 exposed secret findings.',
        })
      );
    }
    return out;
  }

  public async recordRuntimeIssue(params: {
    projectId: string;
    source: 'frontend' | 'backend' | 'api' | 'database';
    message: string;
    endpoint?: string;
  }): Promise<DiagnosticIssue> {
    const categoryMap = {
      frontend: 'Frontend Runtime Error',
      backend: 'Backend Runtime Error',
      api: 'API Integration Error',
      database: 'Database Connectivity Error',
    };
    const hyp = `Hypothesis: unhandled exception or misconfigured handler in ${params.source}${params.endpoint ? ` (${params.endpoint})` : ''}.`;
    return await this.recordIssue({
      projectId: params.projectId,
      runId: null,
      severity: params.source === 'database' || params.source === 'backend' ? 'Critical' : 'High',
      category: categoryMap[params.source],
      filePath: params.endpoint ?? null,
      line: null,
      symbol: null,
      observedFact: `Live Preview observed ${params.source} failure at ${params.endpoint ?? params.source}: ${params.message.slice(0, 320)}`,
      aiHypothesis: hyp,
      description: params.message.slice(0, 300),
      reproductionSteps: `Start Live Preview in VibeCI and inspect ${params.endpoint ?? params.source}.`,
      rootCause: hyp,
      productionImpact: 'Users will encounter runtime failures or broken pages in production.',
      recommendedSolution: `Inspect the ${params.source} handler/logs and fix the failing route or database operation.`,
      suggestedFix: `Repair the ${params.source} error reported during Live Preview health checks.`,
      verificationProcedure: 'Restart Live Preview and confirm all Frontend, Backend, API, and DB health checks pass.',
    });
  }
}
