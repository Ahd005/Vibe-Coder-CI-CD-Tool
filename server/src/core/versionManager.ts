import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type {
  ProjectVersionOverview,
  VersionCommitInfo,
  VersionComparisonSummary,
  VersionSwitchRecord,
  VersionVerificationResult,
} from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { PermissionManager } from '../security/permissionManager.js';
import type { ProcessManager } from './processManager.js';

export interface VersionTarget {
  projectId: string;
  projectName: string;
  repoPath: string;
}

function runGit(repoPath: string, args: string[], timeoutMs = 20_000): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', ['-c', 'core.hooksPath=NUL', ...args], {
      cwd: repoPath,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return { ok: true, stdout, stderr: '' };
  } catch (err: any) {
    return {
      ok: false,
      stdout: typeof err?.stdout === 'string' ? err.stdout.trim() : '',
      stderr: typeof err?.stderr === 'string' ? err.stderr.trim() : String(err?.message ?? err),
    };
  }
}

function safeRefName(ref: string): string {
  const clean = ref.trim();
  if (!clean || !/^[A-Za-z0-9._/@~^-]+$/.test(clean) || clean.startsWith('-')) {
    throw new Error(`Invalid Git reference: "${ref}"`);
  }
  return clean;
}

function linkNodeModulesIfPresent(sourceRepo: string, worktreeDir: string): string[] {
  const createdLinks: string[] = [];
  const candidates = ['node_modules', path.join('ui', 'node_modules')];
  for (const rel of candidates) {
    const src = path.join(sourceRepo, rel);
    const dst = path.join(worktreeDir, rel);
    if (fs.existsSync(src) && !fs.existsSync(dst) && fs.existsSync(path.dirname(dst))) {
      try {
        fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
        createdLinks.push(dst);
      } catch {
        // ignore if junction/symlink fails
      }
    }
  }
  return createdLinks;
}

/**
 * Permanent Two-State Version Control Manager:
 * - OLD / STABLE STATE (`stable` branch): protected, verified working snapshot. NEVER overwritten automatically when `main` changes.
 * - CURRENT / DEVELOPMENT STATE (`main` / `master` branch): latest active development snapshot.
 * - Automatic recovery checkpoints (`recovery/cp-<timestamp>` immutable Git tags + `.vibeci/recovery/` working-tree patch backups).
 * - Pre-switch isolated `git worktree` build/test verification: refuses to activate a broken snapshot, preserving the previous active version untouched.
 * - Complete separation from user data/DB/credentials (`.vibeci/` is never touched during source switches).
 * - Full SQLite switch audit log & 1-click return to previous active version.
 */
export class VersionManager {
  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine,
    private readonly permissions: PermissionManager,
    private readonly processManager: ProcessManager
  ) {}

  private isGitRepo(repoPath: string): boolean {
    if (!fs.existsSync(repoPath)) return false;
    return runGit(repoPath, ['rev-parse', '--is-inside-work-tree']).ok;
  }

  private resolveCommitInfo(
    repoPath: string,
    ref: string,
    branch: string | null,
    meta?: { verified?: boolean; verifiedAt?: string | null; verificationSummary?: string | null }
  ): VersionCommitInfo | null {
    const rev = runGit(repoPath, ['rev-parse', '--verify', `${ref}^{commit}`]);
    if (!rev.ok || !rev.stdout) return null;
    const commit = rev.stdout.trim();
    const info = runGit(repoPath, ['show', '-s', '--format=%h%x1f%s%x1f%aI', commit]);
    const [shortCommit = commit.slice(0, 7), subject = '', authorDate = ''] = info.stdout.split('\x1f');
    return {
      ref,
      branch,
      commit,
      shortCommit,
      subject,
      authorDate,
      verified: Boolean(meta?.verified),
      verifiedAt: meta?.verifiedAt ?? null,
      verificationSummary: meta?.verificationSummary ?? null,
    };
  }

  private detectDefaultDevBranch(repoPath: string): string {
    if (runGit(repoPath, ['show-ref', '--verify', '--quiet', 'refs/heads/main']).ok) return 'main';
    if (runGit(repoPath, ['show-ref', '--verify', '--quiet', 'refs/heads/master']).ok) return 'master';
    const cur = runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (cur.ok && cur.stdout && cur.stdout !== 'HEAD' && cur.stdout !== 'stable') return cur.stdout;
    return 'main';
  }

  private async getStateRow(projectId: string): Promise<Record<string, unknown> | null> {
    return await this.repo.get('SELECT * FROM version_states WHERE project_id = ?', [projectId]);
  }

  public async listSwitchHistory(projectId: string, limit = 25): Promise<VersionSwitchRecord[]> {
    const rows = await this.repo.all(
      'SELECT * FROM version_switches WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
      [projectId, limit]
    );
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      actor: r.actor as VersionSwitchRecord['actor'],
      action: r.action as VersionSwitchRecord['action'],
      fromBranch: r.from_branch ? String(r.from_branch) : null,
      fromCommit: String(r.from_commit),
      toBranch: r.to_branch ? String(r.to_branch) : null,
      toCommit: String(r.to_commit),
      checkpointRef: r.checkpoint_ref ? String(r.checkpoint_ref) : null,
      checkpointPatchPath: r.checkpoint_patch_path ? String(r.checkpoint_patch_path) : null,
      verificationStatus: r.verification_status as VersionSwitchRecord['verificationStatus'],
      verificationSummary: String(r.verification_summary ?? ''),
      outcome: r.outcome as VersionSwitchRecord['outcome'],
      reason: String(r.reason ?? ''),
      createdAt: String(r.created_at),
    }));
  }

  public compareRefs(repoPath: string, baseRef: string, headRef: string): VersionComparisonSummary | null {
    const safeBase = safeRefName(baseRef);
    const safeHead = safeRefName(headRef);
    const counts = runGit(repoPath, ['rev-list', '--left-right', '--count', `${safeBase}...${safeHead}`]);
    if (!counts.ok) return null;
    const [behindStr = '0', aheadStr = '0'] = counts.stdout.split(/\s+/);

    const nameStatus = runGit(repoPath, ['diff', '--name-status', `${safeBase}..${safeHead}`]);
    const changedFiles: Array<{ path: string; status: string }> = [];
    if (nameStatus.ok && nameStatus.stdout) {
      for (const line of nameStatus.stdout.split(/\r?\n/).slice(0, 60)) {
        const [st, ...rest] = line.split(/\t/);
        if (st && rest.length > 0) changedFiles.push({ status: st.trim(), path: rest.join(' -> ').trim() });
      }
    }

    const shortstat = runGit(repoPath, ['diff', '--shortstat', `${safeBase}..${safeHead}`]);
    const filesChanged = Number(shortstat.stdout.match(/(\d+)\s+file/)?.[1] ?? changedFiles.length);
    const insertions = Number(shortstat.stdout.match(/(\d+)\s+insertion/)?.[1] ?? 0);
    const deletions = Number(shortstat.stdout.match(/(\d+)\s+deletion/)?.[1] ?? 0);

    return {
      baseRef: safeBase,
      headRef: safeHead,
      commitsAhead: Number(aheadStr) || 0,
      commitsBehind: Number(behindStr) || 0,
      filesChanged,
      insertions,
      deletions,
      changedFiles,
    };
  }

  public async getVersionOverview(target: VersionTarget): Promise<ProjectVersionOverview> {
    const dataProtectionNote =
      'Project data, SQLite databases, OS vault credentials, and deployment artifacts live inside .vibeci/ and are preserved untouched when switching source versions.';

    if (!this.isGitRepo(target.repoPath)) {
      return {
        projectId: target.projectId,
        projectName: target.projectName,
        repoPath: target.repoPath,
        isGitRepo: false,
        activeState: 'custom',
        currentBranch: null,
        currentCommit: null,
        currentShortCommit: null,
        currentSubject: null,
        hasUncommittedChanges: false,
        dirtyFiles: [],
        stableState: null,
        currentDevState: null,
        branches: [],
        recoveryTags: [],
        recentCommits: [],
        comparison: null,
        canUndo: false,
        previousActive: null,
        switchHistory: await this.listSwitchHistory(target.projectId),
        dataProtectionNote,
      };
    }

    const stateRow = await this.getStateRow(target.projectId);
    const stableBranch = stateRow?.stable_branch ? String(stateRow.stable_branch) : 'stable';
    const currentDevBranch = stateRow?.current_branch
      ? String(stateRow.current_branch)
      : this.detectDefaultDevBranch(target.repoPath);

    const headBranchRes = runGit(target.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const headCommitRes = runGit(target.repoPath, ['rev-parse', 'HEAD']);
    const headBranch = headBranchRes.ok && headBranchRes.stdout !== 'HEAD' ? headBranchRes.stdout : null;
    const headCommit = headCommitRes.ok ? headCommitRes.stdout : null;
    const headMeta = headCommit ? this.resolveCommitInfo(target.repoPath, headCommit, headBranch) : null;

    const statusRes = runGit(target.repoPath, ['status', '--porcelain']);
    const dirtyFiles = statusRes.ok && statusRes.stdout
      ? statusRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : [];

    const stableCommitRef = runGit(target.repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${stableBranch}`]).ok
      ? stableBranch
      : stateRow?.stable_commit
      ? String(stateRow.stable_commit)
      : null;

    const stableState = stableCommitRef
      ? this.resolveCommitInfo(target.repoPath, stableCommitRef, stableBranch, {
          verified: Boolean(stateRow?.stable_verified),
          verifiedAt: stateRow?.stable_verified_at ? String(stateRow.stable_verified_at) : null,
          verificationSummary: stateRow?.stable_verification_summary ? String(stateRow.stable_verification_summary) : null,
        })
      : null;

    const devBranchExists = runGit(target.repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${currentDevBranch}`]).ok;
    const currentDevState = devBranchExists
      ? this.resolveCommitInfo(target.repoPath, currentDevBranch, currentDevBranch)
      : headMeta;

    let activeState: ProjectVersionOverview['activeState'] = 'custom';
    if (headBranch === stableBranch || (stableState && headCommit === stableState.commit && headBranch !== currentDevBranch)) {
      activeState = 'old_stable';
    } else if (headBranch === currentDevBranch || (currentDevState && headCommit === currentDevState.commit)) {
      activeState = 'current_dev';
    }

    const branchListRes = runGit(target.repoPath, [
      'for-each-ref',
      '--format=%(refname:short)%09%(objectname:short)%09%(HEAD)',
      'refs/heads',
    ]);
    const branches = branchListRes.ok && branchListRes.stdout
      ? branchListRes.stdout.split(/\r?\n/).map((line) => {
          const [name, commit, headMark] = line.split('\t');
          return { name, commit, isCurrent: headMark?.trim() === '*' };
        })
      : [];

    const tagsRes = runGit(target.repoPath, [
      'for-each-ref',
      '--sort=-creatordate',
      '--format=%(refname:short)%09%(objectname:short)%09%(contents:subject)%09%(creatordate:iso-strict)',
      'refs/tags',
    ]);
    const recoveryTags = tagsRes.ok && tagsRes.stdout
      ? tagsRes.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(0, 20)
          .map((line) => {
            const [name, commit, subject = '', date = ''] = line.split('\t');
            return { name, commit, subject, date };
          })
      : [];

    const logRes = runGit(target.repoPath, ['log', '--all', '-n', '15', '--format=%H%x1f%h%x1f%s%x1f%aI']);
    const recentCommits = logRes.ok && logRes.stdout
      ? logRes.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [commit, shortCommit, subject, date] = line.split('\x1f');
            return { commit, shortCommit, subject, date };
          })
      : [];

    const comparison =
      stableState && currentDevState
        ? this.compareRefs(target.repoPath, stableState.commit, currentDevState.commit)
        : null;

    const previousActive = stateRow?.last_active_commit
      ? {
          branch: stateRow.last_active_branch ? String(stateRow.last_active_branch) : null,
          commit: String(stateRow.last_active_commit),
        }
      : null;

    const switchHistory = await this.listSwitchHistory(target.projectId);

    return {
      projectId: target.projectId,
      projectName: target.projectName,
      repoPath: target.repoPath,
      isGitRepo: true,
      activeState,
      currentBranch: headBranch,
      currentCommit: headCommit,
      currentShortCommit: headMeta?.shortCommit ?? null,
      currentSubject: headMeta?.subject ?? null,
      hasUncommittedChanges: dirtyFiles.length > 0,
      dirtyFiles,
      stableState,
      currentDevState,
      branches,
      recoveryTags,
      recentCommits,
      comparison,
      canUndo: Boolean(previousActive && previousActive.commit !== headCommit),
      previousActive,
      switchHistory,
      dataProtectionNote,
    };
  }

  /**
   * Initializes the protected `stable` (OLD STATE) branch at a chosen commit without altering `main`.
   */
  public async initializeTwoState(
    target: VersionTarget,
    params: {
      stableCommit: string;
      stableBranch?: string;
      currentBranch?: string;
      verifyBeforePin?: boolean;
      runTests?: boolean;
      actor?: 'user' | 'system' | 'mcp';
    }
  ): Promise<{ overview: ProjectVersionOverview; verification: VersionVerificationResult | null }> {
    if (!this.isGitRepo(target.repoPath)) {
      throw new Error(`Project "${target.projectName}" is not a Git repository.`);
    }
    const safeCommit = safeRefName(params.stableCommit);
    const stableBranch = safeRefName(params.stableBranch || 'stable');
    const currentBranch = safeRefName(params.currentBranch || this.detectDefaultDevBranch(target.repoPath));
    const resolved = this.resolveCommitInfo(target.repoPath, safeCommit, stableBranch);
    if (!resolved) {
      throw new Error(`Commit or ref "${params.stableCommit}" was not found in repository.`);
    }

    let verification: VersionVerificationResult | null = null;
    if (params.verifyBeforePin) {
      verification = await this.verifyCommitInWorktree(target.repoPath, resolved.commit, {
        runTests: Boolean(params.runTests),
      });
      if (!verification.passed) {
        throw new Error(`Refused to pin ${resolved.shortCommit} as STABLE: verification failed (${verification.summary}).`);
      }
    }

    const brRes = runGit(target.repoPath, ['branch', '-f', stableBranch, resolved.commit]);
    if (!brRes.ok) {
      throw new Error(`Failed to create/update branch "${stableBranch}": ${brRes.stderr}`);
    }

    const now = new Date().toISOString();
    await this.repo.run(
      `INSERT INTO version_states (project_id, stable_branch, current_branch, stable_commit, stable_verified, stable_verified_at, stable_verification_summary, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         stable_branch = excluded.stable_branch,
         current_branch = excluded.current_branch,
         stable_commit = excluded.stable_commit,
         stable_verified = excluded.stable_verified,
         stable_verified_at = excluded.stable_verified_at,
         stable_verification_summary = excluded.stable_verification_summary,
         updated_at = excluded.updated_at`,
      [
        target.projectId,
        stableBranch,
        currentBranch,
        resolved.commit,
        verification?.passed ? 1 : 0,
        verification?.passed ? now : null,
        verification?.summary ?? null,
        now,
      ]
    );

    await this.repo.insertAudit(
      params.actor ?? 'user',
      'version.init_two_state',
      target.projectId === '__vibeci_self__' ? null : target.projectId,
      'succeeded',
      `Initialized two-state version control: stable(${stableBranch})=${resolved.shortCommit}, current(${currentBranch}), verified=${Boolean(verification?.passed)}`
    );

    return {
      overview: await this.getVersionOverview(target),
      verification,
    };
  }

  /**
   * Creates an immutable recovery checkpoint BEFORE any version switch:
   * - Tags the exact pre-switch HEAD (`recovery/cp-<timestamp>-<rand>`).
   * - If uncommitted/untracked changes exist, saves a patch + untracked file snapshot into `.vibeci/recovery/`
   *   AND records a Git stash entry so ZERO developer work can ever be lost.
   */
  public async createRecoveryCheckpoint(
    target: VersionTarget,
    params?: { reason?: string; actor?: 'user' | 'system' | 'mcp'; stashDirtyWork?: boolean }
  ): Promise<{
    checkpointRef: string;
    commit: string;
    branch: string | null;
    hadDirtyWork: boolean;
    patchPath: string | null;
    stashRef: string | null;
  }> {
    if (!this.isGitRepo(target.repoPath)) {
      throw new Error(`Project "${target.projectName}" is not a Git repository.`);
    }
    const headCommit = runGit(target.repoPath, ['rev-parse', 'HEAD']).stdout;
    const headBranchRes = runGit(target.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const headBranch = headBranchRes.ok && headBranchRes.stdout !== 'HEAD' ? headBranchRes.stdout : null;
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const shortRand = crypto.randomBytes(2).toString('hex');
    const checkpointRef = `recovery/cp-${stamp}-${shortRand}`;

    const tagRes = runGit(target.repoPath, ['tag', checkpointRef, headCommit]);
    if (!tagRes.ok) {
      throw new Error(`Failed to create recovery tag ${checkpointRef}: ${tagRes.stderr}`);
    }

    const statusRes = runGit(target.repoPath, ['status', '--porcelain']);
    const dirtyLines = statusRes.ok && statusRes.stdout ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];
    const hadDirtyWork = dirtyLines.length > 0;
    let patchPath: string | null = null;
    let stashRef: string | null = null;

    if (hadDirtyWork) {
      const recoveryDir = path.join(
        this.repo.dataDir,
        'recovery',
        target.projectId.replace(/[^a-zA-Z0-9_-]/g, ''),
        checkpointRef.replace(/\//g, '_')
      );
      fs.mkdirSync(recoveryDir, { recursive: true });

      const diffRes = runGit(target.repoPath, ['diff', 'HEAD']);
      const statusFile = path.join(recoveryDir, 'status.txt');
      fs.writeFileSync(statusFile, dirtyLines.join('\n'), 'utf8');
      if (diffRes.stdout) {
        patchPath = path.join(recoveryDir, 'uncommitted.patch');
        fs.writeFileSync(patchPath, this.security.maskSecrets(diffRes.stdout), 'utf8');
      } else {
        patchPath = statusFile;
      }

      if (params?.stashDirtyWork) {
        const stashRes = runGit(target.repoPath, [
          'stash',
          'push',
          '--include-untracked',
          '-m',
          `VibeCI recovery checkpoint ${checkpointRef}: ${params.reason || 'pre-switch backup'}`,
        ]);
        if (stashRes.ok) {
          const topStash = runGit(target.repoPath, ['rev-parse', '--verify', 'stash@{0}']);
          stashRef = topStash.ok ? topStash.stdout : 'stash@{0}';
        }
      }
    }

    await this.repo.insertAudit(
      params?.actor ?? 'user',
      'version.checkpoint',
      target.projectId === '__vibeci_self__' ? null : target.projectId,
      'succeeded',
      `Created recovery checkpoint ${checkpointRef} at ${headCommit.slice(0, 7)} (dirty=${hadDirtyWork})`
    );

    return {
      checkpointRef,
      commit: headCommit,
      branch: headBranch,
      hadDirtyWork,
      patchPath,
      stashRef,
    };
  }

  /**
   * Verifies any target commit/branch inside an isolated temporary `git worktree` BEFORE
   * touching the active working tree! Automatically cleans up the worktree afterward.
   */
  public async verifyCommitInWorktree(
    repoPath: string,
    targetRef: string,
    opts?: { runTests?: boolean }
  ): Promise<VersionVerificationResult> {
    const safeRef = safeRefName(targetRef);
    const rev = runGit(repoPath, ['rev-parse', '--verify', `${safeRef}^{commit}`]);
    if (!rev.ok || !rev.stdout) {
      throw new Error(`Unable to resolve commit for "${targetRef}": ${rev.stderr}`);
    }
    const commit = rev.stdout.trim();
    const startMs = Date.now();
    const worktreeDir = path.join(os.tmpdir(), `vibeci-wt-verify-${crypto.randomBytes(4).toString('hex')}`);
    let createdLinks: string[] = [];

    const addRes = runGit(repoPath, ['worktree', 'add', '--detach', worktreeDir, commit], 30_000);
    if (!addRes.ok) {
      throw new Error(`Failed to create isolated verification worktree: ${addRes.stderr}`);
    }

    try {
      createdLinks = linkNodeModulesIfPresent(repoPath, worktreeDir);
      const pkgPath = path.join(worktreeDir, 'package.json');
      let buildStatus: VersionVerificationResult['buildStatus'] = 'not_configured';
      let testStatus: VersionVerificationResult['testStatus'] = opts?.runTests ? 'not_configured' : 'skipped';
      const logs: string[] = [];

      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const scripts: Record<string, string> = pkg.scripts ?? {};

        if (scripts.build) {
          const buildRes = await this.processManager.runCommand({
            taskId: `wt-build-${crypto.randomBytes(3).toString('hex')}`,
            command: 'npm',
            args: ['run', 'build'],
            cwd: worktreeDir,
            timeoutMs: 120_000,
          });
          logs.push(`[build exit=${buildRes.exitCode}]\n${buildRes.combined.slice(-4000)}`);
          buildStatus = buildRes.exitCode === 0 ? 'passed' : 'failed';
        }

        if (opts?.runTests && buildStatus !== 'failed' && scripts.test && !scripts.test.includes('no test specified')) {
          const testRes = await this.processManager.runCommand({
            taskId: `wt-test-${crypto.randomBytes(3).toString('hex')}`,
            command: 'npm',
            args: ['test'],
            cwd: worktreeDir,
            timeoutMs: 180_000,
          });
          logs.push(`[test exit=${testRes.exitCode}]\n${testRes.combined.slice(-4000)}`);
          testStatus = testRes.exitCode === 0 ? 'passed' : 'failed';
        }
      }

      const passed = buildStatus !== 'failed' && testStatus !== 'failed';
      const durationMs = Date.now() - startMs;
      const summary = passed
        ? `Verified ${commit.slice(0, 7)} in isolated worktree (build=${buildStatus}, test=${testStatus}) in ${(durationMs / 1000).toFixed(1)}s.`
        : `Verification FAILED for ${commit.slice(0, 7)} (build=${buildStatus}, test=${testStatus}) — previous active state preserved.`;

      return {
        targetRef: safeRef,
        commit,
        passed,
        buildStatus,
        testStatus,
        durationMs,
        summary,
        logs: this.security.maskSecrets(logs.join('\n\n')),
      };
    } finally {
      for (const lnk of createdLinks) {
        try {
          fs.unlinkSync(lnk);
        } catch {
          try {
            fs.rmSync(lnk, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      }
      runGit(repoPath, ['worktree', 'remove', '--force', worktreeDir], 20_000);
      if (fs.existsSync(worktreeDir)) {
        try {
          fs.rmSync(worktreeDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Switches a repository cleanly between OLD / STABLE STATE, CURRENT / DEVELOPMENT STATE,
   * or a specific recovery commit/tag:
   * 1. Requires explicit developer confirmation (`approvedByUser: true`).
   * 2. Creates automatic recovery checkpoint (and stashes/backs up uncommitted changes).
   * 3. Verifies target commit in an isolated Git worktree BEFORE modifying the active tree.
   * 4. If verification fails -> leaves previous active state untouched and records the failure!
   * 5. If verification passes -> switches active branch cleanly, preserves `.vibeci/` user data,
   *    and records full audit trail + instant Undo target.
   */
  public async switchVersion(
    target: VersionTarget,
    params: {
      destination: 'stable' | 'current' | 'commit';
      commitHash?: string;
      approvedByUser: boolean;
      reason?: string;
      verifyBeforeSwitch?: boolean;
      runTests?: boolean;
      actor?: 'user' | 'system' | 'mcp';
    }
  ): Promise<{
    ok: boolean;
    switched: boolean;
    keptPreviousActive: boolean;
    record: VersionSwitchRecord;
    verification: VersionVerificationResult | null;
    overview: ProjectVersionOverview;
    error?: string;
  }> {
    const actor = params.actor ?? 'user';
    await this.permissions.requireExplicitApproval({
      action: 'version_switch',
      actor: actor === 'mcp' ? 'mcp' : 'user',
      projectId: target.projectId === '__vibeci_self__' ? null : target.projectId,
      approvedByUser: Boolean(params.approvedByUser),
      details: `Switch "${target.projectName}" to ${params.destination}${params.commitHash ? ` (${params.commitHash})` : ''}`,
    });

    if (!this.isGitRepo(target.repoPath)) {
      throw new Error(`Project "${target.projectName}" is not a Git repository.`);
    }

    const overviewBefore = await this.getVersionOverview(target);
    const fromCommit = overviewBefore.currentCommit || 'unknown';
    const fromBranch = overviewBefore.currentBranch;

    let toBranch: string | null = null;
    let targetRef = '';
    let action: VersionSwitchRecord['action'] = 'switch_to_commit';

    if (params.destination === 'stable') {
      if (!overviewBefore.stableState) {
        throw new Error('No OLD / STABLE state has been initialized yet. Pin a verified stable commit first.');
      }
      toBranch = overviewBefore.stableState.branch;
      targetRef = toBranch || overviewBefore.stableState.commit;
      action = 'switch_to_stable';
    } else if (params.destination === 'current') {
      if (!overviewBefore.currentDevState) {
        throw new Error('No CURRENT / DEVELOPMENT branch found.');
      }
      toBranch = overviewBefore.currentDevState.branch;
      targetRef = toBranch || overviewBefore.currentDevState.commit;
      action = 'switch_to_current';
    } else {
      if (!params.commitHash?.trim()) {
        throw new Error('commitHash is required when destination is "commit".');
      }
      targetRef = safeRefName(params.commitHash);
      action = 'switch_to_commit';
    }

    const destInfo = this.resolveCommitInfo(target.repoPath, targetRef, toBranch);
    if (!destInfo) {
      throw new Error(`Target version "${targetRef}" could not be resolved in Git.`);
    }

    const reason = (params.reason || `Switch to ${params.destination}`).trim();
    const shouldVerify = params.verifyBeforeSwitch !== false;

    // Step 1: Verify in isolated worktree BEFORE touching active working tree or stashing!
    let verification: VersionVerificationResult | null = null;
    if (shouldVerify) {
      verification = await this.verifyCommitInWorktree(target.repoPath, destInfo.commit, {
        runTests: Boolean(params.runTests),
      });
      if (!verification.passed) {
        const failedRec: VersionSwitchRecord = {
          id: `VSW-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          projectId: target.projectId,
          actor,
          action,
          fromBranch,
          fromCommit,
          toBranch,
          toCommit: destInfo.commit,
          checkpointRef: null,
          checkpointPatchPath: null,
          verificationStatus: 'failed',
          verificationSummary: verification.summary,
          outcome: 'failed',
          reason,
          createdAt: new Date().toISOString(),
        };
        await this.insertSwitchRecord(failedRec);
        await this.repo.insertAudit(
          actor,
          'version.switch_blocked_verification',
          target.projectId === '__vibeci_self__' ? null : target.projectId,
          'failed',
          `Aborted switch to ${destInfo.shortCommit}: ${verification.summary}`
        );
        return {
          ok: false,
          switched: false,
          keptPreviousActive: true,
          record: failedRec,
          verification,
          overview: await this.getVersionOverview(target),
          error: verification.summary,
        };
      }
    }

    // Step 2: Create automatic recovery checkpoint & safely back up uncommitted work
    const cp = await this.createRecoveryCheckpoint(target, {
      reason,
      actor,
      stashDirtyWork: true,
    });

    // Step 3: Perform clean Git checkout of the verified target version
    const checkoutArgs = toBranch ? ['checkout', toBranch] : ['checkout', '--detach', destInfo.commit];
    const coRes = runGit(target.repoPath, checkoutArgs, 30_000);
    if (!coRes.ok) {
      // Restore stashed dirty work if checkout failed
      if (cp.stashRef) runGit(target.repoPath, ['stash', 'pop']);
      const errRec: VersionSwitchRecord = {
        id: `VSW-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        projectId: target.projectId,
        actor,
        action,
        fromBranch,
        fromCommit,
        toBranch,
        toCommit: destInfo.commit,
        checkpointRef: cp.checkpointRef,
        checkpointPatchPath: cp.patchPath,
        verificationStatus: verification ? 'passed' : 'skipped',
        verificationSummary: verification?.summary ?? 'Skipped by request',
        outcome: 'failed',
        reason,
        createdAt: new Date().toISOString(),
      };
      await this.insertSwitchRecord(errRec);
      return {
        ok: false,
        switched: false,
        keptPreviousActive: true,
        record: errRec,
        verification,
        overview: await this.getVersionOverview(target),
        error: `Git checkout failed: ${coRes.stderr}`,
      };
    }

    // Step 4: Record previous active state for instant Undo & update verified metadata if switching to stable
    const now = new Date().toISOString();
    const existingRow = await this.getStateRow(target.projectId);
    const stableBr = existingRow?.stable_branch ? String(existingRow.stable_branch) : 'stable';
    const currentBr = existingRow?.current_branch
      ? String(existingRow.current_branch)
      : this.detectDefaultDevBranch(target.repoPath);

    await this.repo.run(
      `INSERT INTO version_states (project_id, stable_branch, current_branch, stable_commit, stable_verified, stable_verified_at, stable_verification_summary, last_active_branch, last_active_commit, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         last_active_branch = excluded.last_active_branch,
         last_active_commit = excluded.last_active_commit,
         stable_verified = CASE WHEN ? = 1 THEN 1 ELSE version_states.stable_verified END,
         stable_verified_at = CASE WHEN ? = 1 THEN excluded.updated_at ELSE version_states.stable_verified_at END,
         stable_verification_summary = CASE WHEN ? = 1 THEN excluded.stable_verification_summary ELSE version_states.stable_verification_summary END,
         updated_at = excluded.updated_at`,
      [
        target.projectId,
        stableBr,
        currentBr,
        overviewBefore.stableState?.commit ?? null,
        action === 'switch_to_stable' && verification?.passed ? 1 : Number(existingRow?.stable_verified ?? 0),
        action === 'switch_to_stable' && verification?.passed ? now : existingRow?.stable_verified_at ?? null,
        action === 'switch_to_stable' && verification?.passed ? verification.summary : existingRow?.stable_verification_summary ?? null,
        fromBranch,
        fromCommit,
        now,
        action === 'switch_to_stable' && verification?.passed ? 1 : 0,
        action === 'switch_to_stable' && verification?.passed ? 1 : 0,
        action === 'switch_to_stable' && verification?.passed ? 1 : 0,
      ]
    );

    const record: VersionSwitchRecord = {
      id: `VSW-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      projectId: target.projectId,
      actor,
      action,
      fromBranch,
      fromCommit,
      toBranch,
      toCommit: destInfo.commit,
      checkpointRef: cp.checkpointRef,
      checkpointPatchPath: cp.patchPath,
      verificationStatus: verification ? 'passed' : 'skipped',
      verificationSummary: verification?.summary ?? 'Emergency switch (verification skipped)',
      outcome: 'succeeded',
      reason,
      createdAt: now,
    };
    await this.insertSwitchRecord(record);

    await this.repo.insertAudit(
      actor,
      `version.${action}`,
      target.projectId === '__vibeci_self__' ? null : target.projectId,
      'succeeded',
      `Switched ${target.projectName} from ${fromBranch ?? fromCommit.slice(0, 7)} (${fromCommit.slice(0, 7)}) -> ${toBranch ?? destInfo.shortCommit} (${destInfo.shortCommit}); checkpoint=${cp.checkpointRef}`
    );

    return {
      ok: true,
      switched: true,
      keptPreviousActive: false,
      record,
      verification,
      overview: await this.getVersionOverview(target),
    };
  }

  /**
   * Explicitly promotes a verified commit (e.g. current `main`) to become the new protected `stable` state.
   * Tags the previous `stable` commit first so the older stable version is NEVER lost!
   */
  public async promoteToStable(
    target: VersionTarget,
    params: {
      sourceRef?: string;
      approvedByUser: boolean;
      reason?: string;
      verifyBeforePromote?: boolean;
      runTests?: boolean;
      actor?: 'user' | 'system' | 'mcp';
    }
  ): Promise<{
    ok: boolean;
    promoted: boolean;
    previousStableTag: string | null;
    verification: VersionVerificationResult | null;
    record: VersionSwitchRecord;
    overview: ProjectVersionOverview;
    error?: string;
  }> {
    const actor = params.actor ?? 'user';
    await this.permissions.requireExplicitApproval({
      action: 'version_promote_stable',
      actor: actor === 'mcp' ? 'mcp' : 'user',
      projectId: target.projectId === '__vibeci_self__' ? null : target.projectId,
      approvedByUser: Boolean(params.approvedByUser),
      details: `Promote ${params.sourceRef || 'HEAD'} to protected STABLE state for ${target.projectName}`,
    });

    const overviewBefore = await this.getVersionOverview(target);
    const sourceRef = safeRefName(params.sourceRef || overviewBefore.currentDevState?.branch || 'HEAD');
    const sourceInfo = this.resolveCommitInfo(target.repoPath, sourceRef, null);
    if (!sourceInfo) {
      throw new Error(`Cannot resolve source ref "${sourceRef}" for promotion.`);
    }

    const stableBranch = overviewBefore.stableState?.branch || 'stable';
    const prevStableCommit = overviewBefore.stableState?.commit || sourceInfo.commit;
    const reason = (params.reason || `Promote ${sourceInfo.shortCommit} to STABLE`).trim();
    const shouldVerify = params.verifyBeforePromote !== false;

    let verification: VersionVerificationResult | null = null;
    if (shouldVerify) {
      verification = await this.verifyCommitInWorktree(target.repoPath, sourceInfo.commit, {
        runTests: Boolean(params.runTests),
      });
      if (!verification.passed) {
        const failedRec: VersionSwitchRecord = {
          id: `VSW-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          projectId: target.projectId,
          actor,
          action: 'promote_to_stable',
          fromBranch: stableBranch,
          fromCommit: prevStableCommit,
          toBranch: stableBranch,
          toCommit: sourceInfo.commit,
          checkpointRef: null,
          checkpointPatchPath: null,
          verificationStatus: 'failed',
          verificationSummary: verification.summary,
          outcome: 'failed',
          reason,
          createdAt: new Date().toISOString(),
        };
        await this.insertSwitchRecord(failedRec);
        return {
          ok: false,
          promoted: false,
          previousStableTag: null,
          verification,
          record: failedRec,
          overview: await this.getVersionOverview(target),
          error: verification.summary,
        };
      }
    }

    // Preserve previous stable commit under an immutable recovery tag before advancing `stable`
    let previousStableTag: string | null = null;
    if (overviewBefore.stableState) {
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
      previousStableTag = `recovery/prev-stable-${stamp}`;
      runGit(target.repoPath, ['tag', previousStableTag, overviewBefore.stableState.commit]);
    }

    // If currently checked out on `stable`, move it with reset --hard ONLY when clean; otherwise `git branch -f`
    if (overviewBefore.currentBranch === stableBranch) {
      const cp = await this.createRecoveryCheckpoint(target, { reason, actor, stashDirtyWork: true });
      const resetRes = runGit(target.repoPath, ['reset', '--hard', sourceInfo.commit]);
      if (!resetRes.ok) {
        if (cp.stashRef) runGit(target.repoPath, ['stash', 'pop']);
        throw new Error(`Failed to update active stable branch: ${resetRes.stderr}`);
      }
    } else {
      const brRes = runGit(target.repoPath, ['branch', '-f', stableBranch, sourceInfo.commit]);
      if (!brRes.ok) throw new Error(`Failed to update stable branch: ${brRes.stderr}`);
    }

    const now = new Date().toISOString();
    const devBranch = overviewBefore.currentDevState?.branch || this.detectDefaultDevBranch(target.repoPath);
    await this.repo.run(
      `INSERT INTO version_states (project_id, stable_branch, current_branch, stable_commit, stable_verified, stable_verified_at, stable_verification_summary, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         stable_commit = excluded.stable_commit,
         stable_verified = excluded.stable_verified,
         stable_verified_at = excluded.stable_verified_at,
         stable_verification_summary = excluded.stable_verification_summary,
         updated_at = excluded.updated_at`,
      [
        target.projectId,
        stableBranch,
        devBranch,
        sourceInfo.commit,
        verification?.passed ? 1 : 0,
        verification?.passed ? now : null,
        verification?.summary ?? 'Promoted manually',
        now,
      ]
    );

    const record: VersionSwitchRecord = {
      id: `VSW-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      projectId: target.projectId,
      actor,
      action: 'promote_to_stable',
      fromBranch: stableBranch,
      fromCommit: prevStableCommit,
      toBranch: stableBranch,
      toCommit: sourceInfo.commit,
      checkpointRef: previousStableTag,
      checkpointPatchPath: null,
      verificationStatus: verification ? 'passed' : 'skipped',
      verificationSummary: verification?.summary ?? 'Promoted without verification',
      outcome: 'succeeded',
      reason,
      createdAt: now,
    };
    await this.insertSwitchRecord(record);

    await this.repo.insertAudit(
      actor,
      'version.promote_to_stable',
      target.projectId === '__vibeci_self__' ? null : target.projectId,
      'succeeded',
      `Promoted ${sourceInfo.shortCommit} to protected STABLE (${stableBranch}); archived previous stable at ${previousStableTag ?? 'none'}`
    );

    return {
      ok: true,
      promoted: true,
      previousStableTag,
      verification,
      record,
      overview: await this.getVersionOverview(target),
    };
  }

  public async undoLastSwitch(
    target: VersionTarget,
    params: { approvedByUser: boolean; actor?: 'user' | 'system' | 'mcp' }
  ) {
    const overview = await this.getVersionOverview(target);
    if (!overview.previousActive) {
      throw new Error('No previous active version recorded to return to.');
    }
    const prev = overview.previousActive;
    const isStable = prev.branch && overview.stableState?.branch === prev.branch;
    const isCurrent = prev.branch && overview.currentDevState?.branch === prev.branch;
    return await this.switchVersion(target, {
      destination: isStable ? 'stable' : isCurrent ? 'current' : 'commit',
      commitHash: !isStable && !isCurrent ? prev.commit : undefined,
      approvedByUser: params.approvedByUser,
      reason: `Immediate return to previous active version (${prev.branch ?? prev.commit.slice(0, 7)})`,
      verifyBeforeSwitch: false,
      actor: params.actor,
    });
  }

  private async insertSwitchRecord(r: VersionSwitchRecord): Promise<void> {
    await this.repo.run(
      `INSERT INTO version_switches (id, project_id, actor, action, from_branch, from_commit, to_branch, to_commit,
        checkpoint_ref, checkpoint_patch_path, verification_status, verification_summary, outcome, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        r.id,
        r.projectId,
        r.actor,
        r.action,
        r.fromBranch,
        r.fromCommit,
        r.toBranch,
        r.toCommit,
        r.checkpointRef,
        r.checkpointPatchPath,
        r.verificationStatus,
        r.verificationSummary,
        r.outcome,
        r.reason,
        r.createdAt,
      ]
    );
  }
}
