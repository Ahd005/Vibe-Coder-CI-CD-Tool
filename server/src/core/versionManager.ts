import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type {
  ExecutionMode,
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

export interface VerificationOptions {
  /** Defaults to true: tests MUST run for a PASS verification. */
  runTests?: boolean;
  /** Defaults to 'isolated_sandbox' (Docker). Never silently falls back to host execution! */
  verificationMode?: ExecutionMode;
  /** Explicit user approval required to run verification locally on host when Docker is unavailable. */
  allowTrustedLocalVerification?: boolean;
  actor?: 'user' | 'system' | 'mcp';
  projectId?: string | null;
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

function makeCollisionSafeTagName(prefix: string): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${prefix}-${stamp}-${rand}`;
}

function createAndVerifyImmutableTag(repoPath: string, tagName: string, expectedCommit: string): void {
  const tagRes = runGit(repoPath, ['tag', tagName, expectedCommit]);
  if (!tagRes.ok) {
    throw new Error(`Failed to create immutable recovery tag "${tagName}": ${tagRes.stderr}`);
  }
  const verifyRes = runGit(repoPath, ['rev-parse', '--verify', `refs/tags/${tagName}^{commit}`]);
  if (!verifyRes.ok || verifyRes.stdout.trim() !== expectedCommit) {
    throw new Error(
      `Recovery tag verification failed for "${tagName}" (expected ${expectedCommit.slice(0, 7)}, got ${verifyRes.stdout || 'missing'}). Aborting operation.`
    );
  }
}

function copyUntrackedBackup(repoPath: string, destDir: string, relPaths: string[]): number {
  let backedUp = 0;
  for (const rel of relPaths) {
    if (!rel || rel.startsWith('.vibeci/') || rel === '.vibeci') continue;
    const src = path.join(repoPath, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(destDir, rel);
    try {
      const st = fs.lstatSync(src);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        fs.cpSync(src, dst, { recursive: true, force: true });
        backedUp++;
      } else if (st.isFile() && st.size < 5 * 1024 * 1024) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        backedUp++;
      }
    } catch {
      // ignore individual unreadable temp file
    }
  }
  return backedUp;
}

/**
 * Production-Hardened Two-State Version Control Manager:
 * - Fail-closed verification: returns PASS, FAIL, BLOCKED, or NOT_RUN. Missing package.json, missing build/test scripts,
 *   or skipped tests NEVER produce PASS.
 * - Docker-isolated verification by default (`isolated_sandbox`). NEVER silently falls back to host execution when Docker
 *   is unavailable; host verification (`trusted_local`) requires explicit user approval (`allowTrustedLocalVerification: true`)
 *   and logs a clear warning + permission record.
 * - Exact commit verification (TOCTOU protection): verifies the exact commit SHA and re-verifies any movable branch ref
 *   immediately before checkout or promotion.
 * - Isolated dependency installation per commit lockfile (`npm ci` inside the worktree — ZERO shared `node_modules`).
 * - Safe recovery checkpoints & Git stash handling: verifies recovery tag creation and stash success before switching;
 *   never silently ignores stash restoration failures; preserves `.vibeci/` ignored user data untouched.
 * - Protected STABLE branch: never overwrites an existing STABLE branch without explicit approval and a verified
 *   collision-safe recovery tag (`recovery/prev-stable-*`).
 * - Safe Undo: verifies the target before undoing unless an explicitly authorized emergency recovery override is used.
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

  private assertExactRefStillAtCommit(repoPath: string, ref: string, expectedCommit: string): { ok: boolean; actualCommit: string | null; error?: string } {
    const rev = runGit(repoPath, ['rev-parse', '--verify', `${ref}^{commit}`]);
    if (!rev.ok || !rev.stdout) {
      return {
        ok: false,
        actualCommit: null,
        error: `TOCTOU check failed: ref "${ref}" could not be resolved right before activation.`,
      };
    }
    const actual = rev.stdout.trim();
    if (actual !== expectedCommit) {
      return {
        ok: false,
        actualCommit: actual,
        error: `TOCTOU protection aborted operation: ref "${ref}" moved from verified commit ${expectedCommit.slice(0, 7)} to ${actual.slice(0, 7)} before activation.`,
      };
    }
    return { ok: true, actualCommit: actual };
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
      'Project data, SQLite databases, OS vault credentials, and deployment artifacts live inside .vibeci/ (gitignored) and are preserved untouched when switching source versions.';

    if (!this.isGitRepo(target.repoPath)) {
      return {
        projectId: target.projectId,
        projectName: target.projectName,
        repoPath: target.repoPath,
        isGitRepo: false,
        dockerAvailable: this.processManager.sandboxAvailable,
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
          .slice(0, 25)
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
      dockerAvailable: this.processManager.sandboxAvailable,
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
   * Initializes the protected `stable` (OLD STATE) branch at a verified commit without altering `main`.
   * - Refuses to overwrite an ALREADY existing `stable` branch unless `approvedByUser` AND `allowOverwriteExistingStable`
   *   are explicitly set, and creates + verifies a collision-safe recovery tag for the previous stable commit first!
   * - Requires real fail-closed verification (`verdict === 'PASS'`, both build & tests executed) by default.
   */
  public async initializeTwoState(
    target: VersionTarget,
    params: {
      stableCommit: string;
      stableBranch?: string;
      currentBranch?: string;
      verifyBeforePin?: boolean;
      runTests?: boolean;
      verificationMode?: ExecutionMode;
      allowTrustedLocalVerification?: boolean;
      approvedByUser?: boolean;
      allowOverwriteExistingStable?: boolean;
      actor?: 'user' | 'system' | 'mcp';
    }
  ): Promise<{
    overview: ProjectVersionOverview;
    verification: VersionVerificationResult | null;
    previousStableTag: string | null;
  }> {
    if (!this.isGitRepo(target.repoPath)) {
      throw new Error(`Project "${target.projectName}" is not a Git repository.`);
    }
    const actor = params.actor ?? 'user';
    const safeCommit = safeRefName(params.stableCommit);
    const stableBranch = safeRefName(params.stableBranch || 'stable');
    const currentBranch = safeRefName(params.currentBranch || this.detectDefaultDevBranch(target.repoPath));
    const resolved = this.resolveCommitInfo(target.repoPath, safeCommit, stableBranch);
    if (!resolved) {
      throw new Error(`Commit or ref "${params.stableCommit}" was not found in repository.`);
    }

    // Protect existing STABLE branch against accidental replacement!
    const existingStable = this.resolveCommitInfo(target.repoPath, `refs/heads/${stableBranch}`, stableBranch);
    let previousStableTag: string | null = null;

    if (existingStable && existingStable.commit !== resolved.commit) {
      if (!params.allowOverwriteExistingStable || !params.approvedByUser) {
        throw new Error(
          `Refused to overwrite existing protected branch "${stableBranch}" (${existingStable.shortCommit}). Explicit approval (approvedByUser + allowOverwriteExistingStable) or Promote to STABLE is required.`
        );
      }
      await this.permissions.requireExplicitApproval({
        action: 'version_promote_stable',
        actor: actor === 'mcp' ? 'mcp' : 'user',
        projectId: target.projectId === '__vibeci_self__' ? null : target.projectId,
        approvedByUser: true,
        details: `Replace existing STABLE branch "${stableBranch}" (${existingStable.shortCommit} -> ${resolved.shortCommit})`,
      });
    }

    let verification: VersionVerificationResult | null = null;
    if (params.verifyBeforePin !== false) {
      verification = await this.verifyCommitInWorktree(target.repoPath, resolved.commit, {
        runTests: params.runTests !== false,
        verificationMode: params.verificationMode,
        allowTrustedLocalVerification: Boolean(params.allowTrustedLocalVerification),
        actor,
        projectId: target.projectId === '__vibeci_self__' ? null : target.projectId,
      });
      if (verification.verdict !== 'PASS') {
        throw new Error(
          `Refused to pin ${resolved.shortCommit} as STABLE: verification verdict=${verification.verdict} (${verification.summary}).`
        );
      }
    }

    // Exact-commit TOCTOU check if caller passed a movable ref
    const exactCheck = this.assertExactRefStillAtCommit(target.repoPath, safeCommit, resolved.commit);
    if (!exactCheck.ok) throw new Error(exactCheck.error);

    // Archive existing STABLE commit under a verified collision-safe recovery tag BEFORE moving `stable`
    if (existingStable && existingStable.commit !== resolved.commit) {
      previousStableTag = makeCollisionSafeTagName('recovery/prev-stable');
      createAndVerifyImmutableTag(target.repoPath, previousStableTag, existingStable.commit);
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
        verification?.verdict === 'PASS' ? 1 : 0,
        verification?.verdict === 'PASS' ? now : null,
        verification?.summary ?? null,
        now,
      ]
    );

    await this.repo.insertAudit(
      actor,
      'version.init_two_state',
      target.projectId === '__vibeci_self__' ? null : target.projectId,
      'succeeded',
      `Initialized two-state version control: stable(${stableBranch})=${resolved.shortCommit}, current(${currentBranch}), verdict=${verification?.verdict ?? 'NOT_RUN'}, prevStableTag=${previousStableTag ?? 'none'}`
    );

    return {
      overview: await this.getVersionOverview(target),
      verification,
      previousStableTag,
    };
  }

  /**
   * Creates an immutable, verified recovery checkpoint BEFORE any version switch:
   * - Creates AND verifies collision-safe Git tag (`recovery/cp-<YYYYMMDDHHmmss>-<rand8>`).
   * - If uncommitted tracked or untracked changes exist:
   *   1. Saves unified diff AND copies untracked files into `.vibeci/recovery/` (never touches `.vibeci/` ignored user data).
   *   2. If `stashDirtyWork` is true, runs `git stash push --include-untracked` and VERIFIES stash creation + clean working tree!
   *      Aborts immediately if tag creation OR stash operation fails!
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
    untrackedBackedUpCount: number;
    stashRef: string | null;
  }> {
    if (!this.isGitRepo(target.repoPath)) {
      throw new Error(`Project "${target.projectName}" is not a Git repository.`);
    }
    const headRes = runGit(target.repoPath, ['rev-parse', 'HEAD']);
    if (!headRes.ok || !headRes.stdout) {
      throw new Error(`Cannot create recovery checkpoint: failed to resolve HEAD (${headRes.stderr}).`);
    }
    const headCommit = headRes.stdout.trim();
    const headBranchRes = runGit(target.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const headBranch = headBranchRes.ok && headBranchRes.stdout !== 'HEAD' ? headBranchRes.stdout : null;
    const checkpointRef = makeCollisionSafeTagName('recovery/cp');

    // Create AND verify immutable recovery tag (throws on any failure!)
    createAndVerifyImmutableTag(target.repoPath, checkpointRef, headCommit);

    const statusRes = runGit(target.repoPath, ['status', '--porcelain']);
    if (!statusRes.ok) {
      throw new Error(`Failed to inspect Git working tree status: ${statusRes.stderr}`);
    }
    const dirtyLines = statusRes.stdout ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];
    const hadDirtyWork = dirtyLines.length > 0;
    let patchPath: string | null = null;
    let stashRef: string | null = null;
    let untrackedBackedUpCount = 0;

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

      // Copy untracked files into recovery backup (excluding gitignored .vibeci/ user data)
      const untrackedFiles = dirtyLines
        .filter((l) => l.startsWith('?? '))
        .map((l) => l.slice(3).trim().replace(/^"|"$/g, ''));
      if (untrackedFiles.length > 0) {
        untrackedBackedUpCount = copyUntrackedBackup(target.repoPath, path.join(recoveryDir, 'untracked'), untrackedFiles);
      }

      if (params?.stashDirtyWork) {
        const beforeStashTop = runGit(target.repoPath, ['rev-parse', '--verify', 'refs/stash']).stdout || null;
        const stashRes = runGit(target.repoPath, [
          'stash',
          'push',
          '--include-untracked',
          '-m',
          `VibeCI recovery checkpoint ${checkpointRef}: ${params.reason || 'pre-switch backup'}`,
        ]);
        if (!stashRes.ok) {
          throw new Error(
            `Aborting switch: failed to stash uncommitted changes (${stashRes.stderr}). Your files remain untouched; recovery backup saved at ${patchPath}.`
          );
        }
        const afterStashTop = runGit(target.repoPath, ['rev-parse', '--verify', 'refs/stash']).stdout || null;
        if (!afterStashTop || afterStashTop === beforeStashTop) {
          throw new Error(
            `Aborting switch: git stash did not create a new stash entry for dirty working tree. Recovery backup saved at ${patchPath}.`
          );
        }
        stashRef = afterStashTop;

        // Verify working tree is now clean before allowing checkout
        const postStatus = runGit(target.repoPath, ['status', '--porcelain']);
        if (postStatus.stdout.trim().length > 0) {
          throw new Error(
            `Aborting switch: working tree still has uncommitted changes after stashing (${postStatus.stdout.trim()}).`
          );
        }
      }
    }

    await this.repo.insertAudit(
      params?.actor ?? 'user',
      'version.checkpoint',
      target.projectId === '__vibeci_self__' ? null : target.projectId,
      'succeeded',
      `Created verified recovery checkpoint ${checkpointRef} at ${headCommit.slice(0, 7)} (dirty=${hadDirtyWork}, untrackedBackedUp=${untrackedBackedUpCount}, stash=${stashRef ? stashRef.slice(0, 7) : 'none'})`
    );

    return {
      checkpointRef,
      commit: headCommit,
      branch: headBranch,
      hadDirtyWork,
      patchPath,
      untrackedBackedUpCount,
      stashRef,
    };
  }

  /**
   * Fail-closed, isolated verification of an exact Git commit in a disposable `git worktree`:
   * - Docker isolation (`isolated_sandbox`) is the DEFAULT. If Docker is unavailable, returns BLOCKED and NEVER
   *   silently falls back to host execution! Host execution (`trusted_local`) requires explicit `allowTrustedLocalVerification: true`.
   * - ZERO shared `node_modules`! Installs dependencies strictly from the target commit's own lockfile when dependencies exist.
   * - Missing package.json, missing build script, missing test script, or skipped tests NEVER produce PASS!
   */
  public async verifyCommitInWorktree(
    repoPath: string,
    targetRef: string,
    opts?: VerificationOptions
  ): Promise<VersionVerificationResult> {
    const safeRef = safeRefName(targetRef);
    const rev = runGit(repoPath, ['rev-parse', '--verify', `${safeRef}^{commit}`]);
    if (!rev.ok || !rev.stdout) {
      throw new Error(`Unable to resolve commit for "${targetRef}": ${rev.stderr}`);
    }
    const commit = rev.stdout.trim();
    const startMs = Date.now();
    const warnings: string[] = [];

    const requestedMode: ExecutionMode = opts?.verificationMode ?? 'isolated_sandbox';
    let effectiveMode: ExecutionMode = requestedMode;

    // B. Docker-isolated execution by default — NEVER silently fall back to host!
    if (requestedMode === 'isolated_sandbox' && !this.processManager.sandboxAvailable) {
      if (!opts?.allowTrustedLocalVerification) {
        const msg =
          'Verification BLOCKED: Docker isolation is enabled by default, but Docker is not installed or running on this machine. Explicitly approve local host verification (allowTrustedLocalVerification: true) to proceed without container isolation.';
        return {
          targetRef: safeRef,
          commit,
          verdict: 'BLOCKED',
          passed: false,
          buildStatus: 'BLOCKED',
          testStatus: 'BLOCKED',
          executionModeUsed: 'isolated_sandbox',
          dependencyIsolation: 'skipped_blocked',
          warnings: [msg],
          durationMs: Date.now() - startMs,
          summary: msg,
          logs: msg,
        };
      }

      // Explicit developer approval recorded for local host verification
      await this.permissions.requireExplicitApproval({
        action: 'version_local_verification',
        actor: opts.actor === 'mcp' ? 'mcp' : 'user',
        projectId: opts.projectId ?? null,
        approvedByUser: true,
        executionMode: 'trusted_local',
        details: `Explicit developer approval to verify commit ${commit.slice(0, 7)} locally on host (Docker unavailable).`,
      });
      effectiveMode = 'trusted_local';
      warnings.push(
        'WARNING: Verification ran in trusted_local mode on host with explicit developer approval because Docker container isolation is unavailable.'
      );
    } else if (requestedMode === 'trusted_local') {
      if (!opts?.allowTrustedLocalVerification) {
        const msg =
          'Verification BLOCKED: trusted_local verification requires explicit developer approval (allowTrustedLocalVerification: true).';
        return {
          targetRef: safeRef,
          commit,
          verdict: 'BLOCKED',
          passed: false,
          buildStatus: 'BLOCKED',
          testStatus: 'BLOCKED',
          executionModeUsed: 'trusted_local',
          dependencyIsolation: 'skipped_blocked',
          warnings: [msg],
          durationMs: Date.now() - startMs,
          summary: msg,
          logs: msg,
        };
      }
      await this.permissions.requireExplicitApproval({
        action: 'version_local_verification',
        actor: opts.actor === 'mcp' ? 'mcp' : 'user',
        projectId: opts.projectId ?? null,
        approvedByUser: true,
        executionMode: 'trusted_local',
        details: `Explicit developer approval for trusted_local verification of ${commit.slice(0, 7)}.`,
      });
      warnings.push('WARNING: Verification ran in trusted_local mode on host (not container-isolated).');
    }

    const runTests = opts?.runTests !== false;
    const worktreeDir = path.join(os.tmpdir(), `vibeci-wt-verify-${crypto.randomBytes(4).toString('hex')}`);
    const addRes = runGit(repoPath, ['worktree', 'add', '--detach', worktreeDir, commit], 30_000);
    if (!addRes.ok) {
      throw new Error(`Failed to create isolated verification worktree: ${addRes.stderr}`);
    }

    try {
      const pkgPath = path.join(worktreeDir, 'package.json');
      const logs: string[] = [];

      // A. Fail closed when package.json is missing!
      if (!fs.existsSync(pkgPath)) {
        const msg = `Verification BLOCKED for ${commit.slice(0, 7)}: package.json not found in target commit (cannot verify build/tests).`;
        return {
          targetRef: safeRef,
          commit,
          verdict: 'BLOCKED',
          passed: false,
          buildStatus: 'NOT_CONFIGURED',
          testStatus: 'NOT_CONFIGURED',
          executionModeUsed: effectiveMode,
          dependencyIsolation: 'skipped_blocked',
          warnings: [...warnings, msg],
          durationMs: Date.now() - startMs,
          summary: msg,
          logs: msg,
        };
      }

      let pkg: Record<string, any>;
      try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      } catch (err) {
        const msg = `Verification FAIL for ${commit.slice(0, 7)}: malformed package.json (${(err as Error).message}).`;
        return {
          targetRef: safeRef,
          commit,
          verdict: 'FAIL',
          passed: false,
          buildStatus: 'FAIL',
          testStatus: 'NOT_RUN',
          executionModeUsed: effectiveMode,
          dependencyIsolation: 'failed',
          warnings,
          durationMs: Date.now() - startMs,
          summary: msg,
          logs: msg,
        };
      }

      const scripts: Record<string, string> = pkg.scripts ?? {};
      const hasBuildScript = Boolean(scripts.build && String(scripts.build).trim().length > 0);
      const hasTestScript = Boolean(
        scripts.test && String(scripts.test).trim().length > 0 && !String(scripts.test).includes('no test specified')
      );

      // A. Fail closed if required build or test scripts are missing!
      if (!hasBuildScript || !hasTestScript) {
        const missing: string[] = [];
        if (!hasBuildScript) missing.push('build');
        if (!hasTestScript) missing.push('test');
        const msg = `Verification BLOCKED for ${commit.slice(0, 7)}: missing required npm script(s): ${missing.join(', ')}.`;
        return {
          targetRef: safeRef,
          commit,
          verdict: 'BLOCKED',
          passed: false,
          buildStatus: hasBuildScript ? 'NOT_RUN' : 'NOT_CONFIGURED',
          testStatus: hasTestScript ? 'NOT_RUN' : 'NOT_CONFIGURED',
          executionModeUsed: effectiveMode,
          dependencyIsolation: 'skipped_blocked',
          warnings: [...warnings, msg],
          durationMs: Date.now() - startMs,
          summary: msg,
          logs: msg,
        };
      }

      // G. Isolated dependency installation from target commit's own lockfile (ZERO shared node_modules!)
      const declaredDeps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) });
      let dependencyIsolation: VersionVerificationResult['dependencyIsolation'] = 'no_dependencies';

      if (declaredDeps.length > 0) {
        const hasLockfile =
          fs.existsSync(path.join(worktreeDir, 'package-lock.json')) ||
          fs.existsSync(path.join(worktreeDir, 'npm-shrinkwrap.json'));
        const installArgs = hasLockfile
          ? ['ci', '--prefer-offline', '--no-audit', '--no-fund']
          : ['install', '--prefer-offline', '--no-audit', '--no-fund'];
        if (!hasLockfile) {
          warnings.push('No package-lock.json found in target commit; ran isolated `npm install` instead of `npm ci`.');
        }
        const instRes = await this.processManager.runCommand({
          taskId: `wt-install-${crypto.randomBytes(3).toString('hex')}`,
          command: 'npm',
          args: installArgs,
          cwd: worktreeDir,
          executionMode: effectiveMode,
          networkMode: 'local',
          timeoutMs: 180_000,
        });
        logs.push(`[isolated install exit=${instRes.exitCode}]\n${instRes.combined.slice(-3000)}`);
        if (instRes.exitCode !== 0) {
          const msg = `Verification FAIL for ${commit.slice(0, 7)}: isolated dependency install failed (exit ${instRes.exitCode}).`;
          return {
            targetRef: safeRef,
            commit,
            verdict: 'FAIL',
            passed: false,
            buildStatus: 'NOT_RUN',
            testStatus: 'NOT_RUN',
            executionModeUsed: effectiveMode,
            dependencyIsolation: 'failed',
            warnings,
            durationMs: Date.now() - startMs,
            summary: msg,
            logs: this.security.maskSecrets(logs.join('\n\n')),
          };
        }
        dependencyIsolation = hasLockfile ? 'isolated_lockfile' : 'isolated_install';

        // Also isolate `ui/` dependencies if `ui/package.json` exists and has dependencies
        const uiDir = path.join(worktreeDir, 'ui');
        const uiPkgPath = path.join(uiDir, 'package.json');
        if (fs.existsSync(uiPkgPath)) {
          try {
            const uiPkg = JSON.parse(fs.readFileSync(uiPkgPath, 'utf8'));
            const uiDeps = Object.keys({ ...(uiPkg.dependencies ?? {}), ...(uiPkg.devDependencies ?? {}) });
            if (uiDeps.length > 0) {
              const uiLock = fs.existsSync(path.join(uiDir, 'package-lock.json'));
              const uiInst = await this.processManager.runCommand({
                taskId: `wt-ui-install-${crypto.randomBytes(3).toString('hex')}`,
                command: 'npm',
                args: uiLock ? ['ci', '--prefer-offline', '--no-audit', '--no-fund'] : ['install', '--prefer-offline', '--no-audit', '--no-fund'],
                cwd: uiDir,
                executionMode: effectiveMode,
                networkMode: 'local',
                timeoutMs: 180_000,
              });
              logs.push(`[isolated ui install exit=${uiInst.exitCode}]\n${uiInst.combined.slice(-2000)}`);
              if (uiInst.exitCode !== 0) {
                const msg = `Verification FAIL for ${commit.slice(0, 7)}: isolated UI dependency install failed (exit ${uiInst.exitCode}).`;
                return {
                  targetRef: safeRef,
                  commit,
                  verdict: 'FAIL',
                  passed: false,
                  buildStatus: 'NOT_RUN',
                  testStatus: 'NOT_RUN',
                  executionModeUsed: effectiveMode,
                  dependencyIsolation: 'failed',
                  warnings,
                  durationMs: Date.now() - startMs,
                  summary: msg,
                  logs: this.security.maskSecrets(logs.join('\n\n')),
                };
              }
            }
          } catch {
            // ignore unreadable ui/package.json
          }
        }
      }

      // Run Build inside isolated worktree (with `--network none` when in Docker!)
      const buildRes = await this.processManager.runCommand({
        taskId: `wt-build-${crypto.randomBytes(3).toString('hex')}`,
        command: 'npm',
        args: ['run', 'build'],
        cwd: worktreeDir,
        executionMode: effectiveMode,
        networkMode: 'strict_offline',
        timeoutMs: 120_000,
      });
      logs.push(`[build exit=${buildRes.exitCode}]\n${buildRes.combined.slice(-4000)}`);
      const buildStatus: VersionVerificationResult['buildStatus'] = buildRes.exitCode === 0 ? 'PASS' : 'FAIL';

      let testStatus: VersionVerificationResult['testStatus'] = 'NOT_RUN';
      if (buildStatus === 'PASS' && runTests) {
        const testRes = await this.processManager.runCommand({
          taskId: `wt-test-${crypto.randomBytes(3).toString('hex')}`,
          command: 'npm',
          args: ['test'],
          cwd: worktreeDir,
          executionMode: effectiveMode,
          networkMode: 'strict_offline',
          timeoutMs: 180_000,
        });
        logs.push(`[test exit=${testRes.exitCode}]\n${testRes.combined.slice(-4000)}`);
        testStatus = testRes.exitCode === 0 ? 'PASS' : 'FAIL';
      }

      // Strict Fail-Closed Verdict: PASS ONLY when BOTH build and test actually ran and passed!
      let verdict: VersionVerificationResult['verdict'];
      if (buildStatus === 'FAIL' || testStatus === 'FAIL') {
        verdict = 'FAIL';
      } else if (buildStatus === 'PASS' && testStatus === 'PASS') {
        verdict = 'PASS';
      } else {
        verdict = 'NOT_RUN';
        warnings.push('Tests were skipped (runTests=false); incomplete verification cannot return PASS.');
      }

      const durationMs = Date.now() - startMs;
      const summary =
        verdict === 'PASS'
          ? `PASS: Verified ${commit.slice(0, 7)} in isolated worktree (${effectiveMode}, deps=${dependencyIsolation}, build=PASS, test=PASS) in ${(durationMs / 1000).toFixed(1)}s.`
          : verdict === 'NOT_RUN'
          ? `NOT_RUN: Build succeeded for ${commit.slice(0, 7)}, but required tests were not executed (cannot mark verified).`
          : `FAIL: Verification failed for ${commit.slice(0, 7)} (build=${buildStatus}, test=${testStatus}) — previous active state preserved.`;

      return {
        targetRef: safeRef,
        commit,
        verdict,
        passed: verdict === 'PASS',
        buildStatus,
        testStatus,
        executionModeUsed: effectiveMode,
        dependencyIsolation,
        warnings,
        durationMs,
        summary,
        logs: this.security.maskSecrets(logs.join('\n\n')),
      };
    } finally {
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
   * 2. Resolves exact target commit SHA and runs fail-closed verification in an isolated worktree
   *    (Docker by default; never silently falls back to host) UNLESS `emergencyRecoveryOverride: true` is authorized.
   * 3. Re-verifies exact commit identity immediately before activation (TOCTOU guard!).
   * 4. Creates verified collision-safe recovery checkpoint & verifies stash succeeded before touching active tree.
   * 5. Checks out target cleanly, verifies `HEAD === expectedCommit`, preserves `.vibeci/` user data,
   *    and if checkout fails, restores stash with explicit conflict checking (never silently ignored!).
   */
  public async switchVersion(
    target: VersionTarget,
    params: {
      destination: 'stable' | 'current' | 'commit';
      commitHash?: string;
      /** Optional exact commit expectation to detect concurrent branch drift (TOCTOU). */
      expectedCommit?: string;
      approvedByUser: boolean;
      reason?: string;
      verifyBeforeSwitch?: boolean;
      runTests?: boolean;
      verificationMode?: ExecutionMode;
      allowTrustedLocalVerification?: boolean;
      emergencyRecoveryOverride?: boolean;
      /** Internal test hook: runs right after verification and before checkout to test TOCTOU protection. */
      _beforeActivateHook?: () => void;
      actor?: 'user' | 'system' | 'mcp';
    }
  ): Promise<{
    ok: boolean;
    switched: boolean;
    keptPreviousActive: boolean;
    record: VersionSwitchRecord;
    verification: VersionVerificationResult | null;
    overview: ProjectVersionOverview;
    recoveryError?: string;
    error?: string;
  }> {
    const actor = params.actor ?? 'user';
    const isEmergency = Boolean(params.emergencyRecoveryOverride);

    await this.permissions.requireExplicitApproval({
      action: isEmergency ? 'version_emergency_recovery' : 'version_switch',
      actor: actor === 'mcp' ? 'mcp' : 'user',
      projectId: target.projectId === '__vibeci_self__' ? null : target.projectId,
      approvedByUser: Boolean(params.approvedByUser),
      details: `${isEmergency ? '[EMERGENCY RECOVERY OVERRIDE] ' : ''}Switch "${target.projectName}" to ${params.destination}${params.commitHash ? ` (${params.commitHash})` : ''}`,
    });

    if (!this.isGitRepo(target.repoPath)) {
      throw new Error(`Project "${target.projectName}" is not a Git repository.`);
    }

    const overviewBefore = await this.getVersionOverview(target);
    const fromCommit = overviewBefore.currentCommit || 'unknown';
    const fromBranch = overviewBefore.currentBranch;

    let toBranch: string | null = null;
    let targetRef = '';
    let action: VersionSwitchRecord['action'] = isEmergency ? 'emergency_recovery' : 'switch_to_commit';

    if (params.destination === 'stable') {
      if (!overviewBefore.stableState) {
        throw new Error('No OLD / STABLE state has been initialized yet. Pin a verified stable commit first.');
      }
      toBranch = overviewBefore.stableState.branch;
      targetRef = toBranch || overviewBefore.stableState.commit;
      if (!isEmergency) action = 'switch_to_stable';
    } else if (params.destination === 'current') {
      if (!overviewBefore.currentDevState) {
        throw new Error('No CURRENT / DEVELOPMENT branch found.');
      }
      toBranch = overviewBefore.currentDevState.branch;
      targetRef = toBranch || overviewBefore.currentDevState.commit;
      if (!isEmergency) action = 'switch_to_current';
    } else {
      if (!params.commitHash?.trim()) {
        throw new Error('commitHash is required when destination is "commit".');
      }
      targetRef = safeRefName(params.commitHash);
      if (!isEmergency) action = 'switch_to_commit';
    }

    const destInfo = this.resolveCommitInfo(target.repoPath, targetRef, toBranch);
    if (!destInfo) {
      throw new Error(`Target version "${targetRef}" could not be resolved in Git.`);
    }

    const expectedCommit = params.expectedCommit ? params.expectedCommit.trim() : destInfo.commit;
    if (destInfo.commit !== expectedCommit) {
      const toctouErr = `TOCTOU protection aborted switch: ref "${targetRef}" currently points to ${destInfo.shortCommit}, expected ${expectedCommit.slice(0, 7)}.`;
      const blockedRec = this.buildRecord({
        projectId: target.projectId,
        actor,
        action,
        fromBranch,
        fromCommit,
        toBranch,
        toCommit: destInfo.commit,
        checkpointRef: null,
        checkpointPatchPath: null,
        verificationStatus: 'BLOCKED',
        verificationSummary: toctouErr,
        outcome: 'blocked',
        reason: params.reason || toctouErr,
      });
      await this.insertSwitchRecord(blockedRec);
      return {
        ok: false,
        switched: false,
        keptPreviousActive: true,
        record: blockedRec,
        verification: null,
        overview: await this.getVersionOverview(target),
        error: toctouErr,
      };
    }

    const reason = (params.reason || (isEmergency ? `EMERGENCY RECOVERY to ${targetRef}` : `Switch to ${params.destination}`)).trim();
    const shouldVerify = !isEmergency && params.verifyBeforeSwitch !== false;

    // Step 1: Fail-closed isolated verification of the exact commit BEFORE touching active working tree!
    let verification: VersionVerificationResult | null = null;
    if (shouldVerify) {
      verification = await this.verifyCommitInWorktree(target.repoPath, destInfo.commit, {
        runTests: params.runTests !== false,
        verificationMode: params.verificationMode,
        allowTrustedLocalVerification: Boolean(params.allowTrustedLocalVerification),
        actor,
        projectId: target.projectId === '__vibeci_self__' ? null : target.projectId,
      });
      if (verification.verdict !== 'PASS') {
        const failedRec = this.buildRecord({
          projectId: target.projectId,
          actor,
          action,
          fromBranch,
          fromCommit,
          toBranch,
          toCommit: destInfo.commit,
          checkpointRef: null,
          checkpointPatchPath: null,
          verificationStatus: verification.verdict,
          verificationSummary: verification.summary,
          outcome: verification.verdict === 'BLOCKED' ? 'blocked' : 'failed',
          reason,
        });
        await this.insertSwitchRecord(failedRec);
        await this.repo.insertAudit(
          actor,
          'version.switch_blocked_verification',
          target.projectId === '__vibeci_self__' ? null : target.projectId,
          'failed',
          `Aborted switch to ${destInfo.shortCommit} (verdict=${verification.verdict}): ${verification.summary}`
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

    // Optional hook for TOCTOU testing right before activation
    params._beforeActivateHook?.();

    // Step 2 (C): Exact-commit TOCTOU re-verification right before checkpoint & checkout!
    if (toBranch) {
      const toctouCheck = this.assertExactRefStillAtCommit(target.repoPath, `refs/heads/${toBranch}`, destInfo.commit);
      if (!toctouCheck.ok) {
        const blockedRec = this.buildRecord({
          projectId: target.projectId,
          actor,
          action,
          fromBranch,
          fromCommit,
          toBranch,
          toCommit: destInfo.commit,
          checkpointRef: null,
          checkpointPatchPath: null,
          verificationStatus: 'BLOCKED',
          verificationSummary: toctouCheck.error!,
          outcome: 'blocked',
          reason,
        });
        await this.insertSwitchRecord(blockedRec);
        await this.repo.insertAudit(
          actor,
          'version.switch_toctou_blocked',
          target.projectId === '__vibeci_self__' ? null : target.projectId,
          'denied',
          toctouCheck.error!
        );
        return {
          ok: false,
          switched: false,
          keptPreviousActive: true,
          record: blockedRec,
          verification,
          overview: await this.getVersionOverview(target),
          error: toctouCheck.error!,
        };
      }
    }

    // Step 3 (D): Create verified recovery checkpoint & safely stash uncommitted changes (aborts on any failure!)
    let cp: Awaited<ReturnType<VersionManager['createRecoveryCheckpoint']>>;
    try {
      cp = await this.createRecoveryCheckpoint(target, {
        reason,
        actor,
        stashDirtyWork: true,
      });
    } catch (cpErr) {
      const msg = (cpErr as Error).message;
      const failedRec = this.buildRecord({
        projectId: target.projectId,
        actor,
        action,
        fromBranch,
        fromCommit,
        toBranch,
        toCommit: destInfo.commit,
        checkpointRef: null,
        checkpointPatchPath: null,
        verificationStatus: verification?.verdict ?? 'NOT_RUN',
        verificationSummary: msg,
        outcome: 'failed',
        reason,
      });
      await this.insertSwitchRecord(failedRec);
      return {
        ok: false,
        switched: false,
        keptPreviousActive: true,
        record: failedRec,
        verification,
        overview: await this.getVersionOverview(target),
        recoveryError: msg,
        error: msg,
      };
    }

    // Step 4: Perform clean Git checkout and verify exact commit landed!
    const checkoutArgs = toBranch ? ['checkout', toBranch] : ['checkout', '--detach', destInfo.commit];
    const coRes = runGit(target.repoPath, checkoutArgs, 30_000);
    const landedCommit = coRes.ok ? runGit(target.repoPath, ['rev-parse', 'HEAD']).stdout.trim() : null;

    if (!coRes.ok || landedCommit !== destInfo.commit) {
      // Restore previous branch/commit & stashed dirty work with EXPLICIT error checking (never silently ignored!)
      let recoveryError: string | undefined;
      if (fromBranch) runGit(target.repoPath, ['checkout', fromBranch]);
      else runGit(target.repoPath, ['checkout', '--detach', fromCommit]);

      if (cp.stashRef) {
        const popRes = runGit(target.repoPath, ['stash', 'pop']);
        if (!popRes.ok) {
          recoveryError = `CRITICAL RECOVERY NOTICE: Checkout failed AND automatic stash restoration reported a conflict/error (${popRes.stderr}). Your original work is preserved at stash ${cp.stashRef.slice(0, 10)}, tag ${cp.checkpointRef}, and backup path ${cp.patchPath ?? 'none'}.`;
        }
      }

      const failMsg = !coRes.ok
        ? `Git checkout failed: ${coRes.stderr}`
        : `Post-checkout commit verification failed: landed on ${landedCommit?.slice(0, 7)}, expected ${destInfo.shortCommit}.`;

      const errRec = this.buildRecord({
        projectId: target.projectId,
        actor,
        action,
        fromBranch,
        fromCommit,
        toBranch,
        toCommit: destInfo.commit,
        checkpointRef: cp.checkpointRef,
        checkpointPatchPath: cp.patchPath,
        checkpointStashRef: cp.stashRef,
        verificationStatus: verification?.verdict ?? 'NOT_RUN',
        verificationSummary: recoveryError ? `${failMsg} | ${recoveryError}` : failMsg,
        outcome: 'failed',
        reason,
      });
      await this.insertSwitchRecord(errRec);
      return {
        ok: false,
        switched: false,
        keptPreviousActive: true,
        record: errRec,
        verification,
        overview: await this.getVersionOverview(target),
        recoveryError,
        error: recoveryError ? `${failMsg} | ${recoveryError}` : failMsg,
      };
    }

    // Step 5: Record previous active state for safe Undo & update verified metadata
    const now = new Date().toISOString();
    const existingRow = await this.getStateRow(target.projectId);
    const stableBr = existingRow?.stable_branch ? String(existingRow.stable_branch) : 'stable';
    const currentBr = existingRow?.current_branch
      ? String(existingRow.current_branch)
      : this.detectDefaultDevBranch(target.repoPath);
    const markStableVerified = action === 'switch_to_stable' && verification?.verdict === 'PASS' ? 1 : 0;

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
        markStableVerified ? 1 : Number(existingRow?.stable_verified ?? 0),
        markStableVerified ? now : existingRow?.stable_verified_at ?? null,
        markStableVerified ? verification!.summary : existingRow?.stable_verification_summary ?? null,
        fromBranch,
        fromCommit,
        now,
        markStableVerified,
        markStableVerified,
        markStableVerified,
      ]
    );

    const record = this.buildRecord({
      projectId: target.projectId,
      actor,
      action,
      fromBranch,
      fromCommit,
      toBranch,
      toCommit: destInfo.commit,
      checkpointRef: cp.checkpointRef,
      checkpointPatchPath: cp.patchPath,
      checkpointStashRef: cp.stashRef,
      verificationStatus: verification ? verification.verdict : 'NOT_RUN',
      verificationSummary: verification
        ? verification.summary
        : 'AUTHORIZED EMERGENCY RECOVERY OVERRIDE — verification bypassed by explicit developer authorization.',
      outcome: 'succeeded',
      reason,
      createdAt: now,
    });
    await this.insertSwitchRecord(record);

    await this.repo.insertAudit(
      actor,
      `version.${action}`,
      target.projectId === '__vibeci_self__' ? null : target.projectId,
      'succeeded',
      `Switched ${target.projectName} from ${fromBranch ?? fromCommit.slice(0, 7)} (${fromCommit.slice(0, 7)}) -> ${toBranch ?? destInfo.shortCommit} (${destInfo.shortCommit}); checkpoint=${cp.checkpointRef}; verdict=${record.verificationStatus}`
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
   * Explicitly promotes a verified commit (e.g. current `main`) to become the new protected `stable` state:
   * - ALWAYS requires real build & test PASS verification (`verdict === 'PASS'`)!
   * - Re-verifies exact commit identity (TOCTOU guard) before updating `stable`.
   * - Creates AND verifies a collision-safe immutable recovery tag (`recovery/prev-stable-<ts>-<rand8>`)
   *   pointing at the previous `stable` commit BEFORE advancing `stable`!
   */
  public async promoteToStable(
    target: VersionTarget,
    params: {
      sourceRef?: string;
      approvedByUser: boolean;
      reason?: string;
      runTests?: boolean;
      verificationMode?: ExecutionMode;
      allowTrustedLocalVerification?: boolean;
      _beforePromoteHook?: () => void;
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

    // Promotion ALWAYS requires full build & test PASS verification!
    const verification = await this.verifyCommitInWorktree(target.repoPath, sourceInfo.commit, {
      runTests: params.runTests !== false,
      verificationMode: params.verificationMode,
      allowTrustedLocalVerification: Boolean(params.allowTrustedLocalVerification),
      actor,
      projectId: target.projectId === '__vibeci_self__' ? null : target.projectId,
    });

    if (verification.verdict !== 'PASS') {
      const failedRec = this.buildRecord({
        projectId: target.projectId,
        actor,
        action: 'promote_to_stable',
        fromBranch: stableBranch,
        fromCommit: prevStableCommit,
        toBranch: stableBranch,
        toCommit: sourceInfo.commit,
        checkpointRef: null,
        checkpointPatchPath: null,
        verificationStatus: verification.verdict,
        verificationSummary: verification.summary,
        outcome: verification.verdict === 'BLOCKED' ? 'blocked' : 'failed',
        reason,
      });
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

    params._beforePromoteHook?.();

    // TOCTOU check: verify sourceRef still resolves to the exact verified commit!
    const toctouCheck = this.assertExactRefStillAtCommit(target.repoPath, sourceRef, sourceInfo.commit);
    if (!toctouCheck.ok) {
      const blockedRec = this.buildRecord({
        projectId: target.projectId,
        actor,
        action: 'promote_to_stable',
        fromBranch: stableBranch,
        fromCommit: prevStableCommit,
        toBranch: stableBranch,
        toCommit: sourceInfo.commit,
        checkpointRef: null,
        checkpointPatchPath: null,
        verificationStatus: 'BLOCKED',
        verificationSummary: toctouCheck.error!,
        outcome: 'blocked',
        reason,
      });
      await this.insertSwitchRecord(blockedRec);
      return {
        ok: false,
        promoted: false,
        previousStableTag: null,
        verification,
        record: blockedRec,
        overview: await this.getVersionOverview(target),
        error: toctouCheck.error!,
      };
    }

    // Create AND verify collision-safe recovery tag for previous STABLE BEFORE advancing `stable`!
    let previousStableTag: string | null = null;
    if (overviewBefore.stableState) {
      previousStableTag = makeCollisionSafeTagName('recovery/prev-stable');
      createAndVerifyImmutableTag(target.repoPath, previousStableTag, overviewBefore.stableState.commit);
    }

    // Advance `stable` safely to exact verified commit
    if (overviewBefore.currentBranch === stableBranch) {
      const cp = await this.createRecoveryCheckpoint(target, { reason, actor, stashDirtyWork: true });
      const resetRes = runGit(target.repoPath, ['reset', '--hard', sourceInfo.commit]);
      if (!resetRes.ok) {
        let restoreNote = '';
        if (cp.stashRef) {
          const popRes = runGit(target.repoPath, ['stash', 'pop']);
          if (!popRes.ok) restoreNote = ` | Stash restore conflict at ${cp.stashRef.slice(0, 10)}`;
        }
        throw new Error(`Failed to update active stable branch: ${resetRes.stderr}${restoreNote}`);
      }
    } else {
      const brRes = runGit(target.repoPath, ['branch', '-f', stableBranch, sourceInfo.commit]);
      if (!brRes.ok) throw new Error(`Failed to update stable branch: ${brRes.stderr}`);
    }

    const now = new Date().toISOString();
    const devBranch = overviewBefore.currentDevState?.branch || this.detectDefaultDevBranch(target.repoPath);
    await this.repo.run(
      `INSERT INTO version_states (project_id, stable_branch, current_branch, stable_commit, stable_verified, stable_verified_at, stable_verification_summary, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         stable_commit = excluded.stable_commit,
         stable_verified = 1,
         stable_verified_at = excluded.stable_verified_at,
         stable_verification_summary = excluded.stable_verification_summary,
         updated_at = excluded.updated_at`,
      [target.projectId, stableBranch, devBranch, sourceInfo.commit, now, verification.summary, now]
    );

    const record = this.buildRecord({
      projectId: target.projectId,
      actor,
      action: 'promote_to_stable',
      fromBranch: stableBranch,
      fromCommit: prevStableCommit,
      toBranch: stableBranch,
      toCommit: sourceInfo.commit,
      checkpointRef: previousStableTag,
      checkpointPatchPath: null,
      verificationStatus: 'PASS',
      verificationSummary: verification.summary,
      outcome: 'succeeded',
      reason,
      createdAt: now,
    });
    await this.insertSwitchRecord(record);

    await this.repo.insertAudit(
      actor,
      'version.promote_to_stable',
      target.projectId === '__vibeci_self__' ? null : target.projectId,
      'succeeded',
      `Promoted verified ${sourceInfo.shortCommit} to protected STABLE (${stableBranch}); archived previous stable at ${previousStableTag ?? 'none'}`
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

  /**
   * Safe Undo / Return to previous active version:
   * - Verifies the previous target commit BEFORE reverting (Docker default unless `allowTrustedLocalVerification: true`)!
   * - Supports explicit `emergencyRecoveryOverride: true` ONLY when authorized by developer for emergency recovery.
   */
  public async undoLastSwitch(
    target: VersionTarget,
    params: {
      approvedByUser: boolean;
      verificationMode?: ExecutionMode;
      allowTrustedLocalVerification?: boolean;
      emergencyRecoveryOverride?: boolean;
      actor?: 'user' | 'system' | 'mcp';
    }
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
      expectedCommit: prev.commit,
      approvedByUser: params.approvedByUser,
      reason: params.emergencyRecoveryOverride
        ? `EMERGENCY UNDO return to previous active version (${prev.branch ?? prev.commit.slice(0, 7)})`
        : `Verified return to previous active version (${prev.branch ?? prev.commit.slice(0, 7)})`,
      verifyBeforeSwitch: !params.emergencyRecoveryOverride,
      runTests: !params.emergencyRecoveryOverride,
      verificationMode: params.verificationMode,
      allowTrustedLocalVerification: Boolean(params.allowTrustedLocalVerification),
      emergencyRecoveryOverride: Boolean(params.emergencyRecoveryOverride),
      actor: params.actor,
    });
  }

  private buildRecord(
    fields: Omit<VersionSwitchRecord, 'id' | 'createdAt'> & { createdAt?: string }
  ): VersionSwitchRecord {
    return {
      ...fields,
      id: `VSW-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      createdAt: fields.createdAt ?? new Date().toISOString(),
    };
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
