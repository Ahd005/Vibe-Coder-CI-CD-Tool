import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AiProviderConfig, CredentialStorageMode, DiagnosticIssue, FixProposal } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import { CredentialStore } from '../security/credentialStore.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProjectManager } from './projectManager.js';
import type { PipelineEngine } from './pipelineEngine.js';

function sha256Text(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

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
      storageMode: (row.storage_mode as CredentialStorageMode) || 'os_vault',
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
        decryptedApiKey = this.credentials.retrieveSecret(base.credentialRef, base.storageMode);
      } catch {
        decryptedApiKey = undefined;
      }
    }
    return { ...base, decryptedApiKey };
  }

  public async saveConfig(params: {
    id?: string;
    provider: AiProviderConfig['provider'];
    model: string;
    endpoint: string;
    apiKey?: string;
    storageMode?: CredentialStorageMode;
    allowCodeSnippets: boolean;
    allowLogs: boolean;
    isActive?: boolean;
  }): Promise<AiProviderConfig> {
    const id = params.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const requestedStorage: CredentialStorageMode = params.storageMode ?? 'os_vault';

    if (params.isActive !== false) {
      await this.repo.run('UPDATE ai_provider_configs SET is_active = 0');
    }

    const existing = await this.repo.get('SELECT credential_ref, storage_mode, masked_api_key FROM ai_provider_configs WHERE id = ?', [id]);
    let credentialRef = existing?.credential_ref ? String(existing.credential_ref) : null;
    let storageMode: CredentialStorageMode = (existing?.storage_mode as CredentialStorageMode) || requestedStorage;
    let maskedKey = existing?.masked_api_key ? String(existing.masked_api_key) : '';

    if (params.apiKey && params.apiKey.trim()) {
      const clean = params.apiKey.trim();
      const stored = this.credentials.storeSecret(clean, {
        existingRef: credentialRef,
        storageMode: requestedStorage,
      });
      credentialRef = stored.ref;
      storageMode = stored.storageMode;
      maskedKey = CredentialStore.maskKeyPreview(clean);
    }

    await this.repo.run(
      `INSERT INTO ai_provider_configs (id, provider, model, endpoint, credential_ref, storage_mode, masked_api_key,
        allow_code_snippets, allow_logs, is_active, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        provider = excluded.provider,
        model = excluded.model,
        endpoint = excluded.endpoint,
        credential_ref = excluded.credential_ref,
        storage_mode = excluded.storage_mode,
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
        storageMode,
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
      `Configured ${params.provider} (${params.model}) storage=${storageMode} backend=${this.credentials.backendType} (SQLite stores ref only)`
    );

    const all = await this.listConfigs();
    return all.find((c) => c.id === id)!;
  }

  private normalizeEndpoint(provider: AiProviderConfig['provider'], rawEndpoint: string): string {
    const trimmed = (rawEndpoint || '').trim().replace(/\/+$/, '');
    if (provider === 'gemini') {
      if (!trimmed) return 'https://generativelanguage.googleapis.com/v1beta';
      return /\/v1(?:beta)?$/i.test(trimmed) ? trimmed : `${trimmed}/v1beta`;
    }
    if (provider === 'openai') {
      if (!trimmed) return 'https://api.openai.com/v1';
      return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
    }
    if (provider === 'claude') {
      if (!trimmed) return 'https://api.anthropic.com';
      return trimmed.replace(/\/v1$/i, '');
    }
    if (provider === 'ollama') {
      return trimmed || 'http://127.0.0.1:11434';
    }
    return trimmed;
  }

  private async extractProviderError(res: Response): Promise<string> {
    try {
      const text = await res.text();
      if (!text) return `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
        const msg =
          typeof parsed.error === 'string'
            ? parsed.error
            : parsed.error?.message || parsed.message || text.slice(0, 180);
        return `HTTP ${res.status}: ${this.security.maskSecrets(String(msg))}`;
      } catch {
        return `HTTP ${res.status}: ${this.security.maskSecrets(text.slice(0, 180))}`;
      }
    } catch {
      return `HTTP ${res.status}`;
    }
  }

  public async testConnection(
    configId?: string,
    override?: { provider?: AiProviderConfig['provider']; model?: string; endpoint?: string; apiKey?: string }
  ): Promise<{ ok: boolean; latencyMs: number; message: string; availableModels?: string[] }> {
    let cfg: (AiProviderConfig & { decryptedApiKey?: string }) | null;
    if (configId) {
      const row = await this.repo.get('SELECT * FROM ai_provider_configs WHERE id = ?', [configId]);
      if (!row) cfg = null;
      else {
        const base = this.mapConfig(row);
        cfg = { ...base, decryptedApiKey: this.credentials.retrieveSecret(base.credentialRef, base.storageMode) };
      }
    } else {
      cfg = await this.getActiveConfig();
    }

    const provider = override?.provider ?? cfg?.provider;
    const model = (override?.model ?? cfg?.model ?? '').trim();
    const endpoint = provider ? this.normalizeEndpoint(provider, override?.endpoint ?? cfg?.endpoint ?? '') : '';
    const apiKey = (override?.apiKey && override.apiKey.trim()) ? override.apiKey.trim() : cfg?.decryptedApiKey;

    if (!provider || !endpoint) {
      return { ok: false, latencyMs: 0, message: 'Choose a provider and enter your API key first.' };
    }
    if (provider !== 'ollama' && !apiKey) {
      return { ok: false, latencyMs: 0, message: `Missing API key for ${provider}. Paste your API key and save it first.` };
    }

    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      let url = endpoint;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (provider === 'ollama') {
        url = `${endpoint}/api/tags`;
      } else if (provider === 'gemini') {
        url = `${endpoint}/models`;
        if (apiKey) headers['x-goog-api-key'] = apiKey;
      } else if (provider === 'claude') {
        url = `${endpoint}/v1/models`;
        if (apiKey) headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        url = `${endpoint}/models`;
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      }
      const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) {
        const detail = await this.extractProviderError(res);
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `${provider} rejected the request (${detail}). Check your API key and endpoint.`,
        };
      }
      let availableModels: string[] | undefined;
      try {
        const data = (await res.json()) as {
          models?: Array<{ name?: string }>;
          data?: Array<{ id?: string }>;
        };
        if (Array.isArray(data.models)) {
          availableModels = data.models
            .map((m) => String(m.name || '').replace(/^models\//, ''))
            .filter(Boolean)
            .slice(0, 12);
        } else if (Array.isArray(data.data)) {
          availableModels = data.data.map((m) => String(m.id || '')).filter(Boolean).slice(0, 12);
        }
      } catch {
        // ignore non-JSON body
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `Connected to ${provider}${model ? ` (${model})` : ''} in ${Date.now() - start} ms.`,
        availableModels,
      };
    } catch (err) {
      clearTimeout(timer);
      const raw = (err as Error).message || 'Network error';
      const hint =
        provider === 'ollama' && /ECONNREFUSED|fetch failed/i.test(raw)
          ? ' Make sure Ollama is running locally (ollama serve).'
          : '';
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: `Could not reach ${provider}: ${this.security.maskSecrets(raw)}.${hint}`,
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
      lines.push(`Observed Fact: ${this.security.maskSecrets(iss.observedFact || iss.description)}`);
      lines.push(`Probable Root Cause (Hypothesis): ${this.security.maskSecrets(iss.aiHypothesis || iss.rootCause)}`);
      lines.push(`Suggested Minimal Fix: ${iss.recommendedSolution}`);
      lines.push(`Verification Command: ${iss.verificationProcedure}`);
      lines.push('');
    }
    lines.push('Instructions & Acceptance Criteria:');
    lines.push('- Make the smallest safe correction.');
    lines.push('- Do not rewrite unrelated project files or remove existing functionality.');
    lines.push('- Do not introduce hardcoded secrets.');
    lines.push('- Run the verification command and return a summary of changes and any remaining errors.');
    return this.security.maskSecrets(lines.join('\n'));
  }

  public async generateAiDiagnosis(projectId: string, issues: DiagnosticIssue[]): Promise<{ provider: string; summary: string; ok: boolean }> {
    const project = await this.projects.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const prompt = this.buildCopyableRepairPrompt(project.name, issues, project.analysis?.frameworks ?? []);
    const cfg = await this.getActiveConfig();

    if (!cfg) {
      return {
        provider: 'local-summary',
        ok: true,
        summary: `No AI API key configured yet. Here is the local structured repair brief for ${issues.length} issue(s):\n\n${prompt}`,
      };
    }

    const endpoint = this.normalizeEndpoint(cfg.provider, cfg.endpoint);
    if (cfg.provider !== 'ollama' && !cfg.decryptedApiKey) {
      return {
        provider: `${cfg.provider}:missing-key`,
        ok: false,
        summary: `Your ${cfg.provider} provider has no API key saved yet. Paste your API key, click "Save & test connection", and try again.\n\nLocal repair prompt you can still copy right now:\n\n${prompt}`,
      };
    }

    const systemInstruction =
      'You are helping a developer understand and fix build, test, and preview problems in plain English. Keep it concise: (1) explain what broke in simple terms, (2) give the smallest safe fix, (3) state how to verify it. Never invent facts not in the report.';
    const sanitizedPrompt = cfg.allowLogs
      ? prompt
      : `Project "${project.name}" (${(project.analysis?.frameworks ?? []).join(', ') || 'Node.js'}) has ${issues.length} open issue(s) in categories: ${issues.map((i) => i.category).join(', ')}.`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      let res: Response;
      let reply = '';
      if (cfg.provider === 'ollama') {
        res = await fetch(`${endpoint}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: cfg.model, system: systemInstruction, prompt: sanitizedPrompt, stream: false }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(await this.extractProviderError(res));
        const data = (await res.json()) as { response?: string };
        reply = data.response ?? '';
      } else if (cfg.provider === 'openai' || cfg.provider === 'openai-compatible') {
        res = await fetch(`${endpoint}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(cfg.decryptedApiKey ? { Authorization: `Bearer ${cfg.decryptedApiKey}` } : {}),
          },
          body: JSON.stringify({
            model: cfg.model,
            messages: [
              { role: 'system', content: systemInstruction },
              { role: 'user', content: sanitizedPrompt },
            ],
          }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(await this.extractProviderError(res));
        const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        reply = data.choices?.[0]?.message?.content ?? '';
      } else if (cfg.provider === 'gemini') {
        res = await fetch(`${endpoint}/models/${encodeURIComponent(cfg.model)}:generateContent`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cfg.decryptedApiKey ?? '',
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ parts: [{ text: sanitizedPrompt }] }],
          }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(await this.extractProviderError(res));
        const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        reply = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
      } else if (cfg.provider === 'claude') {
        res = await fetch(`${endpoint}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': cfg.decryptedApiKey ?? '',
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: cfg.model,
            max_tokens: 1200,
            system: systemInstruction,
            messages: [{ role: 'user', content: sanitizedPrompt }],
          }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(await this.extractProviderError(res));
        const data = (await res.json()) as { content?: Array<{ text?: string }> };
        reply = data.content?.[0]?.text ?? '';
      }
      clearTimeout(timer);
      if (reply) return { provider: `${cfg.provider}:${cfg.model}`, ok: true, summary: this.security.maskSecrets(reply) };
      throw new Error('Provider returned an empty response.');
    } catch (err) {
      clearTimeout(timer);
      const reason = this.security.maskSecrets((err as Error).message || 'Request failed');
      return {
        provider: `${cfg.provider}:error`,
        ok: false,
        summary: `AI provider (${cfg.provider} / ${cfg.model}) returned an error: ${reason}\n\nFallback local repair brief (ready to copy into your coding assistant):\n\n${prompt}`,
      };
    }
  }

  // ---- Safe Checksum-Verified Fix Proposal Manager ----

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
      originalChecksum: r.original_checksum ? String(r.original_checksum) : null,
      postPatchChecksum: r.post_patch_checksum ? String(r.post_patch_checksum) : null,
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
    if (!fs.existsSync(safeAbs)) throw new Error(`Target file does not exist in project: ${params.filePath}`);
    const content = fs.readFileSync(safeAbs, 'utf8');
    if (!content.includes(params.searchBlock)) {
      throw new Error(`Proposed searchBlock was not found verbatim in ${params.filePath}.`);
    }

    const id = `FIX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const createdAt = new Date().toISOString();
    const originalChecksum = sha256Text(content);

    await this.repo.run(
      `INSERT INTO fix_proposals (id, project_id, issue_id, source, title, explanation, file_path,
        search_block, replace_block, original_checksum, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`,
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
        originalChecksum,
        createdAt,
      ]
    );

    await this.repo.insertAudit(
      params.source === 'mcp' ? 'mcp' : 'ai',
      'fix.propose',
      params.projectId,
      'succeeded',
      `Proposed fix ${id} for ${params.filePath} (origSha=${originalChecksum.slice(0, 12)}, awaiting developer approval)`
    );

    return (await this.listFixProposals(params.projectId)).find((f) => f.id === id)!;
  }

  public async applyFixProposal(params: {
    proposalId: string;
    approvedByUser: boolean;
    rerunValidation?: boolean;
  }): Promise<{ proposal: FixProposal; validationRunId: string | null; validationPassed: boolean | null }> {
    const row = await this.repo.get('SELECT * FROM fix_proposals WHERE id = ?', [params.proposalId]);
    if (!row) throw new Error(`Fix proposal not found: ${params.proposalId}`);
    const proposal = this.mapProposal(row);

    const project = await this.projects.getProject(proposal.projectId);
    if (!project) throw new Error(`Project not found: ${proposal.projectId}`);

    await this.permissions.requireExplicitApproval({
      action: 'apply_code_fix',
      actor: 'user',
      projectId: proposal.projectId,
      approvedByUser: params.approvedByUser,
      executionMode: project.executionMode,
      workingDir: project.localPath,
      details: `Apply fix ${proposal.id} to ${proposal.filePath}`,
      scope: 'once',
    });

    const safeAbs = this.security.resolveSafeProjectPath(project.localPath, proposal.filePath);
    const original = fs.readFileSync(safeAbs, 'utf8');
    const currentSha = sha256Text(original);

    if (proposal.originalChecksum && currentSha !== proposal.originalChecksum) {
      await this.repo.run("UPDATE fix_proposals SET status = 'failed' WHERE id = ?", [proposal.id]);
      throw new Error(
        `Patch conflict: ${proposal.filePath} was modified concurrently since proposal ${proposal.id} was created (expected ${proposal.originalChecksum.slice(0, 12)}, found ${currentSha.slice(0, 12)}).`
      );
    }
    if (!original.includes(proposal.searchBlock)) {
      await this.repo.run("UPDATE fix_proposals SET status = 'failed' WHERE id = ?", [proposal.id]);
      throw new Error(`Patch conflict: target block no longer exists in ${proposal.filePath}.`);
    }

    // 1. Save exact pre-patch original contents
    const backupPath = path.join(this.repo.dataDir, 'patch-backups', `${proposal.id}.bak`);
    fs.writeFileSync(backupPath, original, 'utf8');

    // 2. Apply targeted patch & record post-patch SHA-256
    const updated = original.replace(proposal.searchBlock, proposal.replaceBlock);
    const postPatchChecksum = sha256Text(updated);
    fs.writeFileSync(safeAbs, updated, 'utf8');
    const appliedAt = new Date().toISOString();

    let validationRunId: string | null = null;
    let validationPassed: boolean | null = null;
    if (params.rerunValidation !== false) {
      const run = await this.pipelines.runPipeline({ projectId: proposal.projectId, trigger: 'retest' });
      validationRunId = run.id;
      const codeStages = run.stages.filter((s) => s.stageType === 'build' || s.stageType === 'test');
      const codeChecksPassed = codeStages.length > 0 && codeStages.every((s) => s.status === 'passed' || s.status === 'not_applicable');
      validationPassed = run.status === 'passed' || (run.status === 'passed_with_gaps' && codeChecksPassed);
    }

    await this.repo.run(
      `UPDATE fix_proposals SET status = 'approved_applied', backup_path = ?, original_checksum = ?,
       post_patch_checksum = ?, validation_run_id = ?, applied_at = ? WHERE id = ?`,
      [backupPath, currentSha, postPatchChecksum, validationRunId, appliedAt, proposal.id]
    );

    await this.repo.insertAudit(
      'user',
      'fix.apply',
      proposal.projectId,
      'succeeded',
      `Applied fix ${proposal.id} to ${proposal.filePath} (${currentSha.slice(0, 10)} -> ${postPatchChecksum.slice(0, 10)}); validation=${validationPassed}`
    );

    const updatedProposal = (await this.listFixProposals(proposal.projectId)).find((f) => f.id === proposal.id)!;
    return { proposal: updatedProposal, validationRunId, validationPassed };
  }

  /**
   * Reverts an applied patch ONLY when the current file still matches `postPatchChecksum`.
   * If the developer edited the file after patching, refuses automatic overwrite with a conflict error!
   */
  public async revertFixProposal(params: { proposalId: string; approvedByUser: boolean }): Promise<FixProposal> {
    const row = await this.repo.get('SELECT * FROM fix_proposals WHERE id = ?', [params.proposalId]);
    if (!row) throw new Error(`Fix proposal not found: ${params.proposalId}`);
    const proposal = this.mapProposal(row);

    const project = await this.projects.getProject(proposal.projectId);
    if (!project) throw new Error(`Project not found: ${proposal.projectId}`);

    await this.permissions.requireExplicitApproval({
      action: 'revert_code_fix',
      actor: 'user',
      projectId: proposal.projectId,
      approvedByUser: params.approvedByUser,
      executionMode: project.executionMode,
      workingDir: project.localPath,
      details: `Revert applied fix ${proposal.id} on ${proposal.filePath}`,
      scope: 'once',
    });

    if (!proposal.backupPath || !fs.existsSync(proposal.backupPath)) {
      throw new Error(`No patch backup found for ${proposal.id}.`);
    }

    const safeAbs = this.security.resolveSafeProjectPath(project.localPath, proposal.filePath);
    const currentContent = fs.readFileSync(safeAbs, 'utf8');
    const currentSha = sha256Text(currentContent);

    if (proposal.postPatchChecksum && currentSha !== proposal.postPatchChecksum) {
      await this.repo.insertAudit(
        'user',
        'fix.revert',
        proposal.projectId,
        'denied',
        `Refused revert of ${proposal.id}: ${proposal.filePath} was modified after patching (expected ${proposal.postPatchChecksum.slice(0, 10)}, found ${currentSha.slice(0, 10)})`
      );
      throw new Error(
        `Patch conflict: ${proposal.filePath} was modified by the developer after fix ${proposal.id} was applied. Automatic revert refused to avoid overwriting your changes.`
      );
    }

    fs.writeFileSync(safeAbs, fs.readFileSync(proposal.backupPath, 'utf8'), 'utf8');
    await this.repo.run("UPDATE fix_proposals SET status = 'reverted' WHERE id = ?", [proposal.id]);
    await this.repo.insertAudit('user', 'fix.revert', proposal.projectId, 'succeeded', `Reverted fix ${proposal.id} cleanly from verified backup`);
    return (await this.listFixProposals(proposal.projectId)).find((f) => f.id === proposal.id)!;
  }

  public async rejectFixProposal(proposalId: string): Promise<void> {
    await this.repo.run("UPDATE fix_proposals SET status = 'rejected' WHERE id = ?", [proposalId]);
  }
}
