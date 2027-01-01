import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AiProviderConfig, DiagnosticIssue, FixProposal } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import { CredentialStore } from '../security/credentialStore.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProjectManager } from './projectManager.js';
import type { PipelineEngine } from './pipelineEngine.js';

export class AiIntegrationManager {
  constructor(
    private readonly repo: VibeRepository,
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
      hasApiKey: Boolean(row.credential_ref),
      credentialRef: row.credential_ref ? String(row.credential_ref) : null,
      maskedApiKey: String(row.masked_api_key ?? ''),
      allowCodeSnippets: Boolean(row.allow_code_snippets),
      allowLogs: Boolean(row.allow_logs),
      isActive: Boolean(row.is_active),
      updatedAt: String(row.updated_at),
    };
  }

  public async listConfigs(): Promise<AiProviderConfig[]> {
    const rows = await this.repo.all('SELECT * FROM ai_provider_configs ORDER BY is_active DESC, updated_at DESC');
    return rows.map((r) => this.mapConfig(r));
  }

  public async getActiveConfig(): Promise<(AiProviderConfig & { decryptedApiKey?: string }) | null> {
    const row = await this.repo.get('SELECT * FROM ai_provider_configs WHERE is_active = 1 LIMIT 1');
    if (!row) return null;
    const base = this.mapConfig(row);
    let decryptedApiKey: string | undefined;
    if (base.credentialRef) {
      try {
        decryptedApiKey = this.credentials.retrieveSecret(base.credentialRef);
      } catch {
        decryptedApiKey = undefined;
      }
    }
    return { ...base, decryptedApiKey };
  }

  /**
   * Stores API keys strictly in the OS-protected CredentialStore OUTSIDE SQLite.
   * SQLite stores ONLY the opaque `credential_ref`.
   */
  public async saveConfig(params: {
    id?: string;
    provider: AiProviderConfig['provider'];
    model: string;
    endpoint: string;
    apiKey?: string;
    allowCodeSnippets: boolean;
    allowLogs: boolean;
    isActive?: boolean;
  }): Promise<AiProviderConfig> {
    const id = params.id || crypto.randomUUID();
    const now = new Date().toISOString();

    if (params.isActive !== false) {
      await this.repo.run('UPDATE ai_provider_configs SET is_active = 0');
    }

    const existing = await this.repo.get('SELECT credential_ref, masked_api_key FROM ai_provider_configs WHERE id = ?', [id]);
    let credentialRef = existing?.credential_ref ? String(existing.credential_ref) : null;
    let maskedKey = existing?.masked_api_key ? String(existing.masked_api_key) : '';

    if (params.apiKey && params.apiKey.trim()) {
      const clean = params.apiKey.trim();
      credentialRef = this.credentials.storeSecret(clean, credentialRef);
      maskedKey = CredentialStore.maskKeyPreview(clean);
    }

    await this.repo.run(
      `INSERT INTO ai_provider_configs (id, provider, model, endpoint, credential_ref, masked_api_key,
        allow_code_snippets, allow_logs, is_active, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        provider = excluded.provider,
        model = excluded.model,
        endpoint = excluded.endpoint,
        credential_ref = excluded.credential_ref,
        masked_api_key = excluded.masked_api_key,
        allow_code_snippets = excluded.allow_code_snippets,
        allow_logs = excluded.allow_logs,
        is_active = excluded.is_active,
        updated_at = excluded.updated_at`,
      [
        id,
        params.provider,
        params.model.trim(),
        params.endpoint.trim(),
        credentialRef,
        maskedKey,
        params.allowCodeSnippets ? 1 : 0,
        params.allowLogs ? 1 : 0,
        params.isActive !== false ? 1 : 0,
        now,
      ]
    );

    await this.repo.insertAudit(
      'user',
      'ai.configure_provider',
      null,
      'succeeded',
      `Configured ${params.provider} (${params.model}) using vault backend ${this.credentials.backendType} (SQLite holds ref only)`
    );

    const all = await this.listConfigs();
    return all.find((c) => c.id === id)!;
  }

  public async testConnection(configId?: string): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    let cfg: (AiProviderConfig & { decryptedApiKey?: string }) | null;
    if (configId) {
      const row = await this.repo.get('SELECT * FROM ai_provider_configs WHERE id = ?', [configId]);
      if (!row) cfg = null;
      else {
        const base = this.mapConfig(row);
        cfg = { ...base, decryptedApiKey: this.credentials.retrieveSecret(base.credentialRef) };
      }
    } else {
      cfg = await this.getActiveConfig();
    }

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

  public buildCopyableRepairPrompt(projectName: string, issues: DiagnosticIssue[], frameworks: string[] = []): string {
    const open = issues.filter((i) => i.status === 'open');
    const stack = frameworks.length ? frameworks.join(' and ') : 'Node.js';
    if (open.length === 0) {
      return `VibeCI verified ${stack} project "${projectName}" with 0 open issues. Ready for deployment review.`;
    }
    const lines = [
      `You are debugging my ${stack} application ("${projectName}").`,
      '',
      `VibeCI detected ${open.length} real CI/CD issue(s):`,
      '',
    ];
    for (const iss of open.slice(0, 10)) {
      lines.push(`### [${iss.severity}] ${iss.id} — ${iss.category}`);
      if (iss.filePath) lines.push(`Affected file: ${iss.filePath}${iss.line ? `:${iss.line}` : ''}`);
      lines.push(`Observed error: ${this.security.maskSecrets(iss.observedFact || iss.description)}`);
      lines.push(`Probable root cause: ${this.security.maskSecrets(iss.rootCause)}`);
      lines.push(`Expected correction: ${iss.recommendedSolution}`);
      lines.push(`Verification: ${iss.verificationProcedure}`);
      lines.push('');
    }
    lines.push('Instructions:');
    lines.push('- Make the smallest safe correction.');
    lines.push('- Do not rewrite unrelated components or remove existing functionality.');
    lines.push('- Do not introduce hardcoded secrets.');
    lines.push('- Explain the files you intend to modify and verify with the required test command.');
    return this.security.maskSecrets(lines.join('\n'));
  }

  public async generateAiDiagnosis(projectId: string, issues: DiagnosticIssue[]): Promise<{ provider: string; summary: string }> {
    const project = await this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const prompt = this.buildCopyableRepairPrompt(project.name, issues, project.analysis?.frameworks ?? []);
    const cfg = await this.getActiveConfig();

    if (!cfg) {
      return {
        provider: 'local-deterministic',
        summary: `No external LLM configured. Generated local structured repair brief for ${issues.length} issue(s):\n\n${prompt}`,
      };
    }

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

  // ---- Fix Proposal Manager with Safe Patch Backup & Revert ----

  public async listFixProposals(projectId: string): Promise<FixProposal[]> {
    const rows = await this.repo.all('SELECT * FROM fix_proposals WHERE project_id = ? ORDER BY created_at DESC', [projectId]);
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
      backupPath: r.backup_path ? String(r.backup_path) : null,
      status: r.status as FixProposal['status'],
      validationRunId: r.validation_run_id ? String(r.validation_run_id) : null,
      createdAt: String(r.created_at),
      appliedAt: r.applied_at ? String(r.applied_at) : null,
    };
  }

  public async proposeFix(params: {
    projectId: string;
    issueId?: string | null;
    source: 'ai' | 'mcp' | 'heuristic';
    title: string;
    explanation: string;
    filePath: string;
    searchBlock: string;
    replaceBlock: string;
  }): Promise<FixProposal> {
    const project = await this.projects.getProject(params.projectId);
    if (!project) throw new Error(`Project not found: ${params.projectId}`);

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
    await this.repo.run(
      `INSERT INTO fix_proposals (id, project_id, issue_id, source, title, explanation, file_path, search_block, replace_block, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`,
      [
        id,
        params.projectId,
        params.issueId ?? null,
        params.source,
        params.title,
        this.security.maskSecrets(params.explanation),
        params.filePath,
        params.searchBlock,
        params.replaceBlock,
        createdAt,
      ]
    );

    await this.repo.insertAudit(
      params.source === 'mcp' ? 'mcp' : 'ai',
      'fix.propose',
      params.projectId,
      'succeeded',
      `Proposed fix ${id} for ${params.filePath} (awaiting developer approval)`
    );

    const list = await this.listFixProposals(params.projectId);
    return list.find((f) => f.id === id)!;
  }

  public async applyFixProposal(params: {
    proposalId: string;
    approvedByUser: boolean;
    rerunValidation?: boolean;
  }): Promise<{ proposal: FixProposal; validationRunId: string | null; validationPassed: boolean | null }> {
    const row = await this.repo.get('SELECT * FROM fix_proposals WHERE id = ?', [params.proposalId]);
    if (!row) throw new Error(`Fix proposal not found: ${params.proposalId}`);
    const proposal = this.mapProposal(row);

    await this.permissions.requireExplicitApproval({
      action: 'apply_code_fix',
      actor: 'user',
      projectId: proposal.projectId,
      approvedByUser: params.approvedByUser,
      details: `Apply fix ${proposal.id} to ${proposal.filePath}`,
    });

    const project = await this.projects.getProject(proposal.projectId);
    if (!project) throw new Error(`Project not found: ${proposal.projectId}`);

    const safeAbs = this.security.resolveSafeProjectPath(project.localPath, proposal.filePath);
    const original = fs.readFileSync(safeAbs, 'utf8');
    if (!original.includes(proposal.searchBlock)) {
      await this.repo.run("UPDATE fix_proposals SET status = 'failed' WHERE id = ?", [proposal.id]);
      throw new Error(`Patch conflict: ${proposal.filePath} changed since proposal ${proposal.id} was created.`);
    }

    // Save pre-patch backup so the developer can safely revert if needed
    const backupPath = path.join(this.repo.dataDir, 'patch-backups', `${proposal.id}.bak`);
    fs.writeFileSync(backupPath, original, 'utf8');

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

    await this.repo.run(
      "UPDATE fix_proposals SET status = 'approved_applied', backup_path = ?, validation_run_id = ?, applied_at = ? WHERE id = ?",
      [backupPath, validationRunId, appliedAt, proposal.id]
    );

    await this.repo.insertAudit(
      'user',
      'fix.apply',
      proposal.projectId,
      'succeeded',
      `Applied approved fix ${proposal.id} to ${proposal.filePath} (backup saved); validation=${validationPassed}`
    );

    const updatedProposal = (await this.listFixProposals(proposal.projectId)).find((f) => f.id === proposal.id)!;
    return { proposal: updatedProposal, validationRunId, validationPassed };
  }

  public async revertFixProposal(params: { proposalId: string; approvedByUser: boolean }): Promise<FixProposal> {
    const row = await this.repo.get('SELECT * FROM fix_proposals WHERE id = ?', [params.proposalId]);
    if (!row) throw new Error(`Fix proposal not found: ${params.proposalId}`);
    const proposal = this.mapProposal(row);

    await this.permissions.requireExplicitApproval({
      action: 'revert_code_fix',
      actor: 'user',
      projectId: proposal.projectId,
      approvedByUser: params.approvedByUser,
      details: `Revert applied fix ${proposal.id} on ${proposal.filePath}`,
    });

    if (!proposal.backupPath || !fs.existsSync(proposal.backupPath)) {
      throw new Error(`No patch backup found for ${proposal.id}.`);
    }
    const project = await this.projects.getProject(proposal.projectId);
    if (!project) throw new Error(`Project not found: ${proposal.projectId}`);

    const safeAbs = this.security.resolveSafeProjectPath(project.localPath, proposal.filePath);
    fs.writeFileSync(safeAbs, fs.readFileSync(proposal.backupPath, 'utf8'), 'utf8');
    await this.repo.run("UPDATE fix_proposals SET status = 'reverted' WHERE id = ?", [proposal.id]);
    await this.repo.insertAudit('user', 'fix.revert', proposal.projectId, 'succeeded', `Reverted fix ${proposal.id} from backup`);
    return (await this.listFixProposals(proposal.projectId)).find((f) => f.id === proposal.id)!;
  }

  public async rejectFixProposal(proposalId: string): Promise<void> {
    await this.repo.run("UPDATE fix_proposals SET status = 'rejected' WHERE id = ?", [proposalId]);
  }
}
