import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ApplicationProfile, ExecutionMode, NetworkMode, Project, ProjectConfiguration } from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';
import type { ProjectAnalyser } from './projectAnalyser.js';

export class ProjectManager {
  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager,
    private readonly analyser: ProjectAnalyser
  ) {}

  private async loadConfig(projectId: string): Promise<ProjectConfiguration> {
    const row = await this.repo.get('SELECT * FROM project_configurations WHERE project_id = ?', [projectId]);
    if (row) {
      let rawRefs: Record<string, string> = {};
      try {
        if (row.database_refs_json) rawRefs = JSON.parse(String(row.database_refs_json));
      } catch {
        rawRefs = {};
      }
      const disposableTestDbConfirmed = rawRefs.__disposable_confirmed === 'true';
      const databaseRefs: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawRefs)) {
        if (k !== '__disposable_confirmed') databaseRefs[k] = v;
      }
      return {
        projectId: String(row.project_id),
        executionMode: (row.execution_mode as ExecutionMode) || 'trusted_local',
        networkMode: (row.network_mode as NetworkMode) || 'local',
        trustedScriptsApproved: Boolean(row.trusted_scripts_approved),
        disposableTestDbConfirmed,
        deploymentPort: row.deployment_port != null ? Number(row.deployment_port) : null,
        testDatabaseUrlRef: row.test_database_url_ref ? String(row.test_database_url_ref) : null,
        databaseRefs,
        updatedAt: String(row.updated_at),
      };
    }
    const now = new Date().toISOString();
    await this.repo.run(
      `INSERT OR IGNORE INTO project_configurations (project_id, execution_mode, network_mode, trusted_scripts_approved, database_refs_json, updated_at)
       VALUES (?, 'trusted_local', 'local', 0, '{}', ?)`,
      [projectId, now]
    );
    return {
      projectId,
      executionMode: 'trusted_local',
      networkMode: 'local',
      trustedScriptsApproved: false,
      deploymentPort: null,
      testDatabaseUrlRef: null,
      databaseRefs: {},
      updatedAt: now,
    };
  }

  private async mapRow(row: Record<string, unknown>): Promise<Project> {
    const id = String(row.id);
    const config = await this.loadConfig(id);
    return {
      id,
      name: String(row.name),
      sourceType: row.source_type as 'local' | 'github',
      localPath: String(row.local_path),
      repoUrl: row.repo_url ? String(row.repo_url) : null,
      gitBranch: row.git_branch ? String(row.git_branch) : null,
      gitCommit: row.git_commit ? String(row.git_commit) : null,
      isGitRepo: Boolean(row.is_git_repo),
      frontendSubdir: row.frontend_subdir ? String(row.frontend_subdir) : null,
      backendSubdir: row.backend_subdir ? String(row.backend_subdir) : null,
      executionMode: config.executionMode,
      config,
      analysis: row.analysis_json ? JSON.parse(String(row.analysis_json)) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public async listProjects(): Promise<Project[]> {
    const rows = await this.repo.all('SELECT * FROM projects ORDER BY updated_at DESC');
    return await Promise.all(rows.map((r) => this.mapRow(r)));
  }

  public async getProject(id: string): Promise<Project | null> {
    const row = await this.repo.get('SELECT * FROM projects WHERE id = ?', [id]);
    return row ? await this.mapRow(row) : null;
  }

  public async updateConfiguration(
    projectId: string,
    patch: Partial<{
      executionMode: ExecutionMode;
      networkMode: NetworkMode;
      trustedScriptsApproved: boolean;
      disposableTestDbConfirmed: boolean;
      deploymentPort: number | null;
      testDatabaseUrlRef: string | null;
      databaseRefs: Record<string, string>;
    }>
  ): Promise<ProjectConfiguration> {
    const current = await this.loadConfig(projectId);
    const nextMode = patch.executionMode ?? current.executionMode;
    const nextNetMode: NetworkMode = patch.networkMode ?? current.networkMode ?? 'local';
    const nextDisposable = patch.disposableTestDbConfirmed ?? current.disposableTestDbConfirmed ?? false;
    const nextDbRefs: Record<string, string> =
      patch.databaseRefs !== undefined ? { ...(current.databaseRefs ?? {}), ...patch.databaseRefs } : { ...(current.databaseRefs ?? {}) };
    if (nextDisposable) nextDbRefs.__disposable_confirmed = 'true';
    else delete nextDbRefs.__disposable_confirmed;
    this.permissions.validateExecutionMode(nextMode, this.processManager.sandboxAvailable);

    const now = new Date().toISOString();
    await this.repo.run(
      `UPDATE project_configurations SET execution_mode = ?, network_mode = ?, trusted_scripts_approved = ?,
       deployment_port = ?, test_database_url_ref = ?, database_refs_json = ?, updated_at = ? WHERE project_id = ?`,
      [
        nextMode,
        nextNetMode,
        (patch.trustedScriptsApproved ?? current.trustedScriptsApproved) ? 1 : 0,
        patch.deploymentPort !== undefined ? patch.deploymentPort : current.deploymentPort,
        patch.testDatabaseUrlRef !== undefined ? patch.testDatabaseUrlRef : current.testDatabaseUrlRef,
        JSON.stringify(nextDbRefs),
        now,
        projectId,
      ]
    );
    await this.repo.insertAudit(
      'user',
      'project.update_config',
      projectId,
      'succeeded',
      `Updated executionMode=${nextMode}, networkMode=${nextNetMode}, deploymentPort=${patch.deploymentPort ?? current.deploymentPort ?? 'auto'}`
    );
    return await this.loadConfig(projectId);
  }

  public async getApplicationProfile(projectId: string): Promise<ApplicationProfile | null> {
    const saved = await this.repo.get('SELECT profile_json FROM application_profiles WHERE project_id = ?', [projectId]);
    if (saved?.profile_json) {
      return JSON.parse(String(saved.profile_json)) as ApplicationProfile;
    }
    const proj = await this.getProject(projectId);
    return proj?.analysis?.profile ?? null;
  }

  public async saveApplicationProfile(
    projectId: string,
    patch: Partial<Pick<ApplicationProfile, 'businessDomain' | 'architecture'>>
  ): Promise<ApplicationProfile> {
    const project = await this.reanalyseProject(projectId);
    const current = (await this.getApplicationProfile(projectId)) ?? project.analysis!.profile!;
    const updated: ApplicationProfile = {
      ...current,
      projectId,
      businessDomain: patch.businessDomain ? { ...current.businessDomain, ...patch.businessDomain } : current.businessDomain,
      architecture: patch.architecture ? { ...current.architecture, ...patch.architecture } : current.architecture,
      userEdited: true,
      generatedAt: new Date().toISOString(),
    };
    await this.repo.run(
      `INSERT INTO application_profiles (project_id, profile_json, user_edited, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(project_id) DO UPDATE SET profile_json = excluded.profile_json, user_edited = 1, updated_at = excluded.updated_at`,
      [projectId, JSON.stringify(updated), updated.generatedAt]
    );
    return updated;
  }

  public async inspectGitMetadata(dir: string): Promise<{ isGitRepo: boolean; branch: string | null; commit: string | null }> {
    const gitDir = path.join(dir, '.git');
    if (!fs.existsSync(gitDir)) {
      return { isGitRepo: false, branch: null, commit: null };
    }
    const branchRes = await this.processManager.runCommand({
      taskId: `git-branch-${crypto.randomUUID()}`,
      command: 'git',
      args: ['-c', 'core.hooksPath=NUL', 'rev-parse', '--abbrev-ref', 'HEAD'],
      cwd: dir,
      timeoutMs: 10_000,
    });
    const commitRes = await this.processManager.runCommand({
      taskId: `git-commit-${crypto.randomUUID()}`,
      command: 'git',
      args: ['-c', 'core.hooksPath=NUL', 'rev-parse', '--short=12', 'HEAD'],
      cwd: dir,
      timeoutMs: 10_000,
    });
    return {
      isGitRepo: branchRes.exitCode === 0,
      branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : null,
      commit: commitRes.exitCode === 0 ? commitRes.stdout.trim() : null,
    };
  }

  public async connectLocalProject(params: {
    localPath: string;
    name?: string;
    frontendSubdir?: string;
    backendSubdir?: string;
    executionMode?: ExecutionMode;
  }): Promise<Project> {
    const resolved = path.resolve(params.localPath.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Directory does not exist or is not accessible: ${resolved}`);
    }
    const canonical = fs.realpathSync(resolved);
    const mode = params.executionMode ?? 'trusted_local';
    this.permissions.validateExecutionMode(mode, this.processManager.sandboxAvailable);

    const existing = await this.repo.get('SELECT * FROM projects WHERE local_path = ?', [canonical]);
    const gitInfo = await this.inspectGitMetadata(canonical);
    const analysis = this.analyser.analyse(canonical, {
      frontendSubdir: params.frontendSubdir,
      backendSubdir: params.backendSubdir,
      dockerAvailable: this.processManager.sandboxAvailable,
    });
    const now = new Date().toISOString();

    if (existing) {
      const id = String(existing.id);
      await this.repo.run(
        `UPDATE projects SET name = ?, git_branch = ?, git_commit = ?, is_git_repo = ?,
         frontend_subdir = ?, backend_subdir = ?, analysis_json = ?, updated_at = ?
         WHERE id = ?`,
        [
          params.name?.trim() || String(existing.name),
          gitInfo.branch,
          gitInfo.commit,
          gitInfo.isGitRepo ? 1 : 0,
          params.frontendSubdir ?? (existing.frontend_subdir ? String(existing.frontend_subdir) : null),
          params.backendSubdir ?? (existing.backend_subdir ? String(existing.backend_subdir) : null),
          JSON.stringify(analysis),
          now,
          id,
        ]
      );
      await this.repo.insertAudit('user', 'project.reconnect_local', id, 'succeeded', `Re-analysed ${canonical}`);
      return (await this.getProject(id))!;
    }

    const id = crypto.randomUUID();
    const projectName = params.name?.trim() || path.basename(canonical);
    await this.repo.transaction([
      {
        sql: `INSERT INTO projects (id, name, source_type, local_path, repo_url, git_branch, git_commit, is_git_repo,
              frontend_subdir, backend_subdir, analysis_json, created_at, updated_at)
              VALUES (?, ?, 'local', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          id,
          projectName,
          canonical,
          gitInfo.branch,
          gitInfo.commit,
          gitInfo.isGitRepo ? 1 : 0,
          params.frontendSubdir ?? null,
          params.backendSubdir ?? null,
          JSON.stringify(analysis),
          now,
          now,
        ],
      },
      {
        sql: `INSERT INTO project_configurations (project_id, execution_mode, trusted_scripts_approved, updated_at)
              VALUES (?, ?, 0, ?)`,
        params: [id, mode, now],
      },
    ]);

    await this.repo.insertAudit('user', 'project.connect_local', id, 'succeeded', `Connected local project ${projectName} (mode=${mode})`);
    return (await this.getProject(id))!;
  }

  public async connectGithubRepository(params: {
    repoUrl: string;
    branch?: string;
    name?: string;
  }): Promise<Project> {
    const cleanUrl = params.repoUrl.trim();
    if (!/^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?|git@github\.com:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?)$/.test(cleanUrl)) {
      throw new Error('Invalid GitHub repository URL. Provide a valid https://github.com/owner/repo or git@github.com:owner/repo URL.');
    }

    const repoSlug = cleanUrl
      .replace(/\.git$/, '')
      .split(/[/:]/)
      .slice(-2)
      .join('-')
      .replace(/[^A-Za-z0-9_.-]/g, '_');

    const targetDir = path.join(this.repo.dataDir, 'repos', repoSlug);
    // Disable hooks, submodules, and external filter execution during Git clone/fetch
    const safeGitFlags = ['-c', 'core.hooksPath=NUL', '-c', 'submodule.recurse=false', '-c', 'filter.lfs.smudge=cat'];

    if (fs.existsSync(path.join(targetDir, '.git'))) {
      const fetchRes = await this.processManager.runCommand({
        taskId: `git-fetch-${crypto.randomUUID()}`,
        command: 'git',
        args: [...safeGitFlags, 'fetch', '--all', '--prune'],
        cwd: targetDir,
        timeoutMs: 60_000,
      });
      if (fetchRes.exitCode !== 0) {
        throw new Error(`Failed to fetch repository: ${fetchRes.combined}`);
      }
      if (params.branch?.trim()) {
        await this.processManager.runCommand({
          taskId: `git-checkout-${crypto.randomUUID()}`,
          command: 'git',
          args: [...safeGitFlags, 'checkout', params.branch.trim()],
          cwd: targetDir,
          timeoutMs: 30_000,
        });
      }
    } else {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      const cloneArgs = [...safeGitFlags, 'clone', '--depth', '50', '--no-recurse-submodules'];
      if (params.branch?.trim()) cloneArgs.push('--branch', params.branch.trim());
      cloneArgs.push(cleanUrl, targetDir);
      const cloneRes = await this.processManager.runCommand({
        taskId: `git-clone-${crypto.randomUUID()}`,
        command: 'git',
        args: cloneArgs,
        cwd: path.join(this.repo.dataDir, 'repos'),
        timeoutMs: 120_000,
      });
      if (cloneRes.exitCode !== 0) {
        throw new Error(`Failed to clone repository: ${cloneRes.combined}`);
      }
    }

    const canonical = fs.realpathSync(targetDir);
    const gitInfo = await this.inspectGitMetadata(canonical);
    const analysis = this.analyser.analyse(canonical, { dockerAvailable: this.processManager.sandboxAvailable });
    const now = new Date().toISOString();

    const existing = await this.repo.get('SELECT id FROM projects WHERE local_path = ?', [canonical]);
    if (existing) {
      const id = String(existing.id);
      await this.repo.run(
        `UPDATE projects SET repo_url = ?, git_branch = ?, git_commit = ?, is_git_repo = 1,
         analysis_json = ?, updated_at = ? WHERE id = ?`,
        [cleanUrl, gitInfo.branch, gitInfo.commit, JSON.stringify(analysis), now, id]
      );
      await this.repo.insertAudit('user', 'project.sync_github', id, 'succeeded', `Synced ${cleanUrl} safely (hooks/submodules disabled)`);
      return (await this.getProject(id))!;
    }

    const id = crypto.randomUUID();
    const projectName = params.name?.trim() || repoSlug;
    await this.repo.transaction([
      {
        sql: `INSERT INTO projects (id, name, source_type, local_path, repo_url, git_branch, git_commit, is_git_repo,
              analysis_json, created_at, updated_at)
              VALUES (?, ?, 'github', ?, ?, ?, ?, 1, ?, ?, ?)`,
        params: [id, projectName, canonical, cleanUrl, gitInfo.branch, gitInfo.commit, JSON.stringify(analysis), now, now],
      },
      {
        sql: `INSERT INTO project_configurations (project_id, execution_mode, trusted_scripts_approved, updated_at)
              VALUES (?, 'trusted_local', 0, ?)`,
        params: [id, now],
      },
    ]);

    await this.repo.insertAudit('user', 'project.connect_github', id, 'succeeded', `Cloned ${cleanUrl} locally (hooks/submodules disabled)`);
    return (await this.getProject(id))!;
  }

  public async reanalyseProject(projectId: string, toolchainOverrides?: Record<string, boolean>): Promise<Project> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const gitInfo = await this.inspectGitMetadata(project.localPath);
    const analysis = this.analyser.analyse(project.localPath, {
      frontendSubdir: project.frontendSubdir,
      backendSubdir: project.backendSubdir,
      dockerAvailable: this.processManager.sandboxAvailable,
      toolchainOverrides,
    });
    const now = new Date().toISOString();
    await this.repo.run(
      'UPDATE projects SET git_branch = ?, git_commit = ?, is_git_repo = ?, analysis_json = ?, updated_at = ? WHERE id = ?',
      [gitInfo.branch, gitInfo.commit, gitInfo.isGitRepo ? 1 : 0, JSON.stringify(analysis), now, projectId]
    );
    await this.repo.insertAudit('user', 'project.analyse', projectId, 'succeeded', 'Read-only static analysis completed');
    return (await this.getProject(projectId))!;
  }

  public async deleteProject(projectId: string): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) return;
    await this.repo.run('DELETE FROM projects WHERE id = ?', [projectId]);
    await this.repo.insertAudit('user', 'project.disconnect', projectId, 'succeeded', `Disconnected ${project.name} (files preserved)`);
  }
}
