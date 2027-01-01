import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AiProviderConfig, DiagnosticIssue, FixProposal } from '../types.js';
import type { VibeDatabase } from '../db/database.js';
import { CredentialStore } from '../security/credentialStore.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProjectManager } from './projectManager.js';
import type { PipelineEngine } from './pipelineEngine.js';

export class AiIntegrationManager {
  constructor(
    private readonly db: VibeDatabase,
    private readonly credentials: CredentialStore,
    private readonly security: SecurityEngine,
    private readonly permissions: PermissionManager,
    private readonly projects: ProjectManager,
    private readonly pipelines: PipelineEngine
  ) {}

  private mapConfig(row: Record<string, unknown>): AiProviderConfig {
    return {
      id: String(row.id),
      provider: row.provider as AiProviderConfig['provider'],
      model: String(row.model),
      endpoint: String(row.endpoint),
      hasApiKey: Boolean(row.encrypted_api_key),
      maskedApiKey: String(row.masked_api_key ?? ''),
      allowCodeSnippets: Boolean(row.allow_code_snippets),
      allowLogs: Boolean(row.allow_logs),
      isActive: Boolean(row.is_active),
      updatedAt: String(row.updated_at),
    };
  }

  public listConfigs(): AiProviderConfig[] {
    const rows = this.db.db
      .prepare('SELECT * FROM ai_configs ORDER BY is_active DESC, updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapConfig(r));
  }

  public getActiveConfig(): (AiProviderConfig & { decryptedApiKey?: string }) | null {
    const row = this.db.db
      .prepare('SELECT * FROM ai_configs WHERE is_active = 1 LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
    const base = this.mapConfig(row);
    let decryptedApiKey: string | undefined;
    if (row.encrypted_api_key) {
      try {
        decryptedApiKey = this.credentials.decrypt(String(row.encrypted_api_key));
      } catch {
        decryptedApiKey = undefined;
      }
    }
    return { ...base, decryptedApiKey };
  }

  public saveConfig(params: {
    id?: string;
    provider: AiProviderConfig['provider'];
    model: string;
    endpoint: string;
    apiKey?: string;
    allowCodeSnippets: boolean;
    allowLogs: boolean;
    isActive?: boolean;
  }): AiProviderConfig {
    const id = params.id || crypto.randomUUID();
    const now = new Date().toISOString();

    if (params.isActive !== false) {
      this.db.db.prepare('UPDATE ai_configs SET is_active = 0').run();
    }

    const existing = this.db.db
      .prepare('SELECT encrypted_api_key, masked_api_key FROM ai_configs WHERE id = ?')
      .get(id) as { encrypted_api_key?: string; masked_api_key?: string } | undefined;

    let encryptedKey = existing?.encrypted_api_key ?? null;
    let maskedKey = existing?.masked_api_key ?? '';

    if (params.apiKey && params.apiKey.trim()) {
      const clean = params.apiKey.trim();
      encryptedKey = this.credentials.encrypt(clean);
      maskedKey = CredentialStore.maskKeyPreview(clean);
    }

    this.db.db
      .prepare(
        `INSERT INTO ai_configs (id, provider, model, endpoint, encrypted_api_key, masked_api_key,
          allow_code_snippets, allow_logs, is_active, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          provider = excluded.provider,
          model = excluded.model,
          endpoint = excluded.endpoint,
          encrypted_api_key = excluded.encrypted_api_key,
          masked_api_key = excluded.masked_api_key,
          allow_code_snippets = excluded.allow_code_snippets,
          allow_logs = excluded.allow_logs,
          is_active = excluded.is_active,
          updated_at = excluded.updated_at`
      )
      .run(
        id,
        params.provider,
        params.model.trim(),
        params.endpoint.trim(),
        encryptedKey,
        maskedKey,
        params.allowCodeSnippets ? 1 : 0,
        params.allowLogs ? 1 : 0,
        params.isActive !== false ? 1 : 0,
        now
      );

    this.db.insertAudit(
      'user',
      'ai.configure_provider',
      null,
      'succeeded',
      `Configured ${params.provider} (${params.model}) at ${params.endpoint} (key stored encrypted)`
    );

    return this.listConfigs().find((c) => c.id === id)!;
  }

  public async testConnection(configId?: string): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const cfg = configId
      ? (() => {
          const row = this.db.db.prepare('SELECT * FROM ai_configs WHERE id = ?').get(configId) as
            | Record<string, unknown>
            | undefined;
          if (!row) return null;
          return {
            ...this.mapConfig(row),
            decryptedApiKey: row.encrypted_api_key ? this.credentials.decrypt(String(row.encrypted_api_key)) : undefined,
          };
        })()
      : this.getActiveConfig();

    if (!cfg) {
      return { ok: false, latencyMs: 0, message: 'No active AI provider configured.' };
    }

    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      let url = cfg.endpoint.replace(/\/$/, '');
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (cfg.provider === 'ollama') {
        url = `${url}/api/tags`;
      } else if (cfg.provider === 'gemini') {
        url = `${url}/models?key=${encodeURIComponent(cfg.decryptedApiKey ?? '')}`;
      } else if (cfg.provider === 'claude') {
        url = `${url}/v1/models`;
        if (cfg.decryptedApiKey) headers['x-api-key'] = cfg.decryptedApiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        url = `${url}/models`;
        if (cfg.decryptedApiKey) headers['Authorization'] = `Bearer ${cfg.decryptedApiKey}`;
      }

      const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
      clearTimeout(timer);
      return {
        ok: res.ok,
        latencyMs: Date.now() - start,
        message: res.ok
          ? `Connected to ${cfg.provider} (${cfg.model}) successfully (HTTP ${res.status}).`
          : `Provider responded with HTTP ${res.status}. Verify endpoint and credentials.`,
      };
    } catch (err) {
      clearTimeout(timer);
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: `Connection failed: ${this.security.maskSecrets((err as Error).message)}`,
      };
    }
  }

  /**
   * Generates a clean, secret-masked AI repair prompt for pasting into Antigravity, Cursor, Claude Code, or Windsurf
   * (zero source code dump; only targeted diagnostics & verification commands).
   */
  public buildCopyableRepairPrompt(projectName: string, issues: DiagnosticIssue[]): string {
    const open = issues.filter((i) => i.status === 'open');
    if (open.length === 0) {
      return `VibeCI verified project "${projectName}" with 0 open issues. Ready for deployment review.`;
    }
    const lines = [
      `# VibeCI Diagnostic Repair Brief — ${projectName}`,
      `Please diagnose and propose minimal, safe code fixes for the following ${open.length} verified CI/CD issue(s).`,
      `Do NOT introduce hardcoded secrets or modify unrelated files.`,
      '',
    ];
    for (const iss of open.slice(0, 10)) {
      lines.push(`## [${iss.severity}] ${iss.id} — ${iss.category}`);
      if (iss.filePath) lines.push(`- Location: \`${iss.filePath}${iss.line ? `:${iss.line}` : ''}\``);
      lines.push(`- Observation: ${this.security.maskSecrets(iss.description)}`);
      lines.push(`- Root Cause: ${this.security.maskSecrets(iss.rootCause)}`);
      lines.push(`- Recommended Solution: ${iss.recommendedSolution}`);
      lines.push(`- Verification: ${iss.verificationProcedure}`);
      lines.push('');
    }
    return this.security.maskSecrets(lines.join('\n'));
  }

  /**
   * Requests an AI diagnosis summary using the configured provider (or falls back cleanly to local deterministic analysis).
   */
  public async generateAiDiagnosis(projectId: string, issues: DiagnosticIssue[]): Promise<{ provider: string; summary: string }> {
    const project = this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const prompt = this.buildCopyableRepairPrompt(project.name, issues);
    const cfg = this.getActiveConfig();

    if (!cfg) {
      return {
        provider: 'local-deterministic',
        summary:
          `No external LLM configured. Generated local structured repair brief for ${issues.length} issue(s):\n\n` +
          prompt,
      };
    }

    // Respect context-sharing setting: if cloud provider and allowLogs=false, do not send logs
    const sanitizedPrompt = cfg.allowLogs
      ? prompt
      : `Project ${project.name} has ${issues.length} issue(s) in categories: ${issues.map((i) => i.category).join(', ')}.`;

    try {
      let reply = '';
      if (cfg.provider === 'ollama') {
        const res = await fetch(`${cfg.endpoint.replace(/\/$/, '')}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: cfg.model, prompt: sanitizedPrompt, stream: false }),
        });
        const data = (await res.json()) as { response?: string };
        reply = data.response ?? '';
      } else if (cfg.provider === 'openai' || cfg.provider === 'openai-compatible') {
        const res = await fetch(`${cfg.endpoint.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(cfg.decryptedApiKey ? { Authorization: `Bearer ${cfg.decryptedApiKey}` } : {}),
          },
          body: JSON.stringify({
            model: cfg.model,
            messages: [
              { role: 'system', content: 'You are a concise senior DevOps & debugging engineer. Propose targeted, minimal fixes.' },
              { role: 'user', content: sanitizedPrompt },
            ],
          }),
        });
        const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        reply = data.choices?.[0]?.message?.content ?? '';
      } else if (cfg.provider === 'gemini') {
        const res = await fetch(
          `${cfg.endpoint.replace(/\/$/, '')}/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(
            cfg.decryptedApiKey ?? ''
          )}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ parts: [{ text: sanitizedPrompt }] }] }),
          }
        );
        const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        reply = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
      } else if (cfg.provider === 'claude') {
        const res = await fetch(`${cfg.endpoint.replace(/\/$/, '')}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': cfg.decryptedApiKey ?? '',
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: cfg.model,
            max_tokens: 1024,
            messages: [{ role: 'user', content: sanitizedPrompt }],
          }),
        });
        const data = (await res.json()) as { content?: Array<{ text?: string }> };
        reply = data.content?.[0]?.text ?? '';
      }

      if (reply) {
        return { provider: `${cfg.provider}:${cfg.model}`, summary: this.security.maskSecrets(reply) };
      }
    } catch {
      // graceful fallback
    }

    return {
      provider: 'local-fallback',
      summary: `AI provider (${cfg.provider}) was unreachable; returning local diagnostic brief instead:\n\n${prompt}`,
    };
  }

  // ---- Fix Proposal Manager (AI/MCP proposes, Developer explicitly approves & applies) ----

  public listFixProposals(projectId: string): FixProposal[] {
    const rows = this.db.db
      .prepare('SELECT * FROM fix_proposals WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProposal(r));
  }

  private mapProposal(r: Record<string, unknown>): FixProposal {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      issueId: r.issue_id ? String(r.issue_id) : null,
      source: r.source as FixProposal['source'],
      title: String(r.title),
      explanation: String(r.explanation),
      filePath: String(r.file_path),
      searchBlock: String(r.search_block),
      replaceBlock: String(r.replace_block),
      status: r.status as FixProposal['status'],
      validationRunId: r.validation_run_id ? String(r.validation_run_id) : null,
      createdAt: String(r.created_at),
      appliedAt: r.applied_at ? String(r.applied_at) : null,
    };
  }

  /**
   * Records a targeted code fix proposal without mutating any project file.
   */
  public proposeFix(params: {
    projectId: string;
    issueId?: string | null;
    source: 'ai' | 'mcp' | 'heuristic';
    title: string;
    explanation: string;
    filePath: string;
    searchBlock: string;
    replaceBlock: string;
  }): FixProposal {
    const project = this.projects.getProject(params.projectId);
    if (!project) throw new Error(`Project not found: ${params.projectId}`);

    // Verify target path stays inside project boundary and search block exists
    const safeAbs = this.security.resolveSafeProjectPath(project.localPath, params.filePath);
    if (!fs.existsSync(safeAbs)) {
      throw new Error(`Target file does not exist in project: ${params.filePath}`);
    }
    const content = fs.readFileSync(safeAbs, 'utf8');
    if (!content.includes(params.searchBlock)) {
      throw new Error(`Proposed searchBlock was not found verbatim in ${params.filePath}.`);
    }

    const id = `FIX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const createdAt = new Date().toISOString();
    this.db.db
      .prepare(
        `INSERT INTO fix_proposals (id, project_id, issue_id, source, title, explanation, file_path, search_block, replace_block, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`
      )
      .run(
        id,
        params.projectId,
        params.issueId ?? null,
        params.source,
        params.title,
        this.security.maskSecrets(params.explanation),
        params.filePath,
        params.searchBlock,
        params.replaceBlock,
        createdAt
      );

    this.db.insertAudit(
      params.source === 'mcp' ? 'mcp' : 'ai',
      'fix.propose',
      params.projectId,
      'succeeded',
      `Proposed fix ${id} for ${params.filePath} (awaiting developer approval)`
    );

    return this.listFixProposals(params.projectId).find((f) => f.id === id)!;
  }

  /**
   * Applies an explicitly approved fix proposal inside the sandboxed project boundary,
   * and optionally re-runs the pipeline to validate the fix.
   */
  public async applyFixProposal(params: {
    proposalId: string;
    approvedByUser: boolean;
    rerunValidation?: boolean;
  }): Promise<{ proposal: FixProposal; validationRunId: string | null; validationPassed: boolean | null }> {
    const row = this.db.db
      .prepare('SELECT * FROM fix_proposals WHERE id = ?')
      .get(params.proposalId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Fix proposal not found: ${params.proposalId}`);
    const proposal = this.mapProposal(row);

    this.permissions.requireExplicitApproval({
      action: 'apply_code_fix',
      actor: 'user',
      projectId: proposal.projectId,
      approvedByUser: params.approvedByUser,
      details: `Apply fix ${proposal.id} to ${proposal.filePath}`,
    });

    const project = this.projects.getProject(proposal.projectId);
    if (!project) throw new Error(`Project not found: ${proposal.projectId}`);

    const safeAbs = this.security.resolveSafeProjectPath(project.localPath, proposal.filePath);
    const original = fs.readFileSync(safeAbs, 'utf8');
    if (!original.includes(proposal.searchBlock)) {
      this.db.db.prepare("UPDATE fix_proposals SET status = 'failed' WHERE id = ?").run(proposal.id);
      throw new Error(`Cannot apply fix ${proposal.id}: file contents changed since proposal was created.`);
    }

    const updated = original.replace(proposal.searchBlock, proposal.replaceBlock);
    fs.writeFileSync(safeAbs, updated, 'utf8');
    const appliedAt = new Date().toISOString();

    let validationRunId: string | null = null;
    let validationPassed: boolean | null = null;

    if (params.rerunValidation !== false) {
      const run = await this.pipelines.runPipeline({ projectId: proposal.projectId, trigger: 'retest' });
      validationRunId = run.id;
      validationPassed = run.status === 'passed';
    }

    this.db.db
      .prepare("UPDATE fix_proposals SET status = 'approved_applied', validation_run_id = ?, applied_at = ? WHERE id = ?")
      .run(validationRunId, appliedAt, proposal.id);

    this.db.insertAudit(
      'user',
      'fix.apply',
      proposal.projectId,
      'succeeded',
      `Applied approved fix ${proposal.id} to ${proposal.filePath}; validation=${validationPassed}`
    );

    const updatedProposal = this.listFixProposals(proposal.projectId).find((f) => f.id === proposal.id)!;
    return { proposal: updatedProposal, validationRunId, validationPassed };
  }

  public rejectFixProposal(proposalId: string): void {
    this.db.db.prepare("UPDATE fix_proposals SET status = 'rejected' WHERE id = ?").run(proposalId);
  }
}
