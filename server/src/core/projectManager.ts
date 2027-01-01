import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Project } from '../types.js';
import type { VibeDatabase } from '../db/database.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { ProcessManager } from './processManager.js';
import type { ProjectAnalyser } from './projectAnalyser.js';

export class ProjectManager {
  constructor(
    private readonly db: VibeDatabase,
    private readonly security: SecurityEngine,
    private readonly processManager: ProcessManager,
    private readonly analyser: ProjectAnalyser
  ) {}

  private mapRow(row: Record<string, unknown>): Project {
    return {
      id: String(row.id),
      name: String(row.name),
      sourceType: row.source_type as 'local' | 'github',
      localPath: String(row.local_path),
      repoUrl: row.repo_url ? String(row.repo_url) : null,
      gitBranch: row.git_branch ? String(row.git_branch) : null,
      gitCommit: row.git_commit ? String(row.git_commit) : null,
      isGitRepo: Boolean(row.is_git_repo),
      frontendSubdir: row.frontend_subdir ? String(row.frontend_subdir) : null,
      backendSubdir: row.backend_subdir ? String(row.backend_subdir) : null,
      analysis: row.analysis_json ? JSON.parse(String(row.analysis_json)) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public listProjects(): Project[] {
    const rows = this.db.db
      .prepare('SELECT * FROM projects ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  public getProject(id: string): Project | null {
    const row = this.db.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  public async inspectGitMetadata(dir: string): Promise<{ isGitRepo: boolean; branch: string | null; commit: string | null }> {
    const gitDir = path.join(dir, '.git');
    if (!fs.existsSync(gitDir)) {
      return { isGitRepo: false, branch: null, commit: null };
    }
    const branchRes = await this.processManager.runCommand({
      taskId: `git-branch-${crypto.randomUUID()}`,
      command: 'git',
      args: ['rev-parse', '--abbrev-ref', 'HEAD'],
      cwd: dir,
      timeoutMs: 10_000,
    });
    const commitRes = await this.processManager.runCommand({
      taskId: `git-commit-${crypto.randomUUID()}`,
      command: 'git',
      args: ['rev-parse', '--short=12', 'HEAD'],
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
  }): Promise<Project> {
    const resolved = path.resolve(params.localPath.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Directory does not exist or is not accessible: ${resolved}`);
    }
    const canonical = fs.realpathSync(resolved);

    // Check if already connected
    const existing = this.db.db
      .prepare('SELECT * FROM projects WHERE local_path = ?')
      .get(canonical) as Record<string, unknown> | undefined;

    const gitInfo = await this.inspectGitMetadata(canonical);
    const analysis = this.analyser.analyse(canonical, {
      frontendSubdir: params.frontendSubdir,
      backendSubdir: params.backendSubdir,
    });
    const now = new Date().toISOString();

    if (existing) {
      this.db.db
        .prepare(
          `UPDATE projects SET name = ?, git_branch = ?, git_commit = ?, is_git_repo = ?,
           frontend_subdir = ?, backend_subdir = ?, analysis_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          params.name?.trim() || String(existing.name),
          gitInfo.branch,
          gitInfo.commit,
          gitInfo.isGitRepo ? 1 : 0,
          params.frontendSubdir ?? (existing.frontend_subdir ? String(existing.frontend_subdir) : null),
          params.backendSubdir ?? (existing.backend_subdir ? String(existing.backend_subdir) : null),
          JSON.stringify(analysis),
          now,
          String(existing.id)
        );
      this.db.insertAudit('user', 'project.reconnect_local', String(existing.id), 'succeeded', `Re-analysed ${canonical}`);
      return this.getProject(String(existing.id))!;
    }

    const id = crypto.randomUUID();
    const projectName = params.name?.trim() || path.basename(canonical);
    this.db.db
      .prepare(
        `INSERT INTO projects (id, name, source_type, local_path, repo_url, git_branch, git_commit, is_git_repo,
          frontend_subdir, backend_subdir, analysis_json, created_at, updated_at)
         VALUES (?, ?, 'local', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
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
        now
      );

    this.db.insertAudit('user', 'project.connect_local', id, 'succeeded', `Connected local project ${projectName}`);
    return this.getProject(id)!;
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

    const targetDir = path.join(this.db.dataDir, 'repos', repoSlug);

    if (fs.existsSync(path.join(targetDir, '.git'))) {
      const fetchRes = await this.processManager.runCommand({
        taskId: `git-fetch-${crypto.randomUUID()}`,
        command: 'git',
        args: ['-c', 'core.hooksPath=NUL', 'fetch', '--all', '--prune'],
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
          args: ['-c', 'core.hooksPath=NUL', 'checkout', params.branch.trim()],
          cwd: targetDir,
          timeoutMs: 30_000,
        });
      }
    } else {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      const cloneArgs = ['-c', 'core.hooksPath=NUL', 'clone', '--depth', '50'];
      if (params.branch?.trim()) {
        cloneArgs.push('--branch', params.branch.trim());
      }
      cloneArgs.push(cleanUrl, targetDir);
      const cloneRes = await this.processManager.runCommand({
        taskId: `git-clone-${crypto.randomUUID()}`,
        command: 'git',
        args: cloneArgs,
        cwd: path.join(this.db.dataDir, 'repos'),
        timeoutMs: 120_000,
      });
      if (cloneRes.exitCode !== 0) {
        throw new Error(`Failed to clone repository: ${cloneRes.combined}`);
      }
    }

    const canonical = fs.realpathSync(targetDir);
    const gitInfo = await this.inspectGitMetadata(canonical);
    const analysis = this.analyser.analyse(canonical);
    const now = new Date().toISOString();

    const existing = this.db.db
      .prepare('SELECT id FROM projects WHERE local_path = ?')
      .get(canonical) as { id: string } | undefined;

    if (existing) {
      this.db.db
        .prepare(
          `UPDATE projects SET repo_url = ?, git_branch = ?, git_commit = ?, is_git_repo = 1,
           analysis_json = ?, updated_at = ? WHERE id = ?`
        )
        .run(cleanUrl, gitInfo.branch, gitInfo.commit, JSON.stringify(analysis), now, existing.id);
      this.db.insertAudit('user', 'project.sync_github', existing.id, 'succeeded', `Synced ${cleanUrl}`);
      return this.getProject(existing.id)!;
    }

    const id = crypto.randomUUID();
    const projectName = params.name?.trim() || repoSlug;
    this.db.db
      .prepare(
        `INSERT INTO projects (id, name, source_type, local_path, repo_url, git_branch, git_commit, is_git_repo,
          analysis_json, created_at, updated_at)
         VALUES (?, ?, 'github', ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .run(id, projectName, canonical, cleanUrl, gitInfo.branch, gitInfo.commit, JSON.stringify(analysis), now, now);

    this.db.insertAudit('user', 'project.connect_github', id, 'succeeded', `Cloned ${cleanUrl} locally (hooks disabled)`);
    return this.getProject(id)!;
  }

  public async reanalyseProject(projectId: string): Promise<Project> {
    const project = this.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const gitInfo = await this.inspectGitMetadata(project.localPath);
    const analysis = this.analyser.analyse(project.localPath, {
      frontendSubdir: project.frontendSubdir,
      backendSubdir: project.backendSubdir,
    });
    const now = new Date().toISOString();
    this.db.db
      .prepare(
        'UPDATE projects SET git_branch = ?, git_commit = ?, is_git_repo = ?, analysis_json = ?, updated_at = ? WHERE id = ?'
      )
      .run(gitInfo.branch, gitInfo.commit, gitInfo.isGitRepo ? 1 : 0, JSON.stringify(analysis), now, projectId);
    this.db.insertAudit('user', 'project.analyse', projectId, 'succeeded', 'Read-only static analysis completed');
    return this.getProject(projectId)!;
  }

  public deleteProject(projectId: string): void {
    // Only deletes VibeCI metadata — NEVER touches developer project files!
    const project = this.getProject(projectId);
    if (!project) return;
    this.db.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    this.db.insertAudit('user', 'project.disconnect', projectId, 'succeeded', `Disconnected ${project.name} (files preserved)`);
  }
}
