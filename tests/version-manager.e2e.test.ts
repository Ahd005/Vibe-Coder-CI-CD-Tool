import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { VibeCiEngine } from '../server/dist/core/engine.js';
import { handleMcpToolCall } from '../server/dist/mcp/mcpServer.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-version-mgr-prod-'));
  const dataDir = path.join(tempRoot, 'vibeci-data');
  const repoDir = path.join(tempRoot, 'sample-two-state-app');
  fs.mkdirSync(repoDir, { recursive: true });

  const engine = await VibeCiEngine.create(dataDir);

  try {
    // Prepare a real Git repository with V1 (OLD / STABLE) and V2 (CURRENT / DEVELOPMENT)
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'dev@vibeci.local']);
    git(repoDir, ['config', 'user.name', 'VibeCI Dev']);

    writeFiles(repoDir, {
      '.gitignore': '.vibeci/\n',
      'package.json': JSON.stringify({
        name: 'two-state-demo',
        version: '1.0.0',
        scripts: {
          build: 'node -e "const v = require(\'./app.js\'); if (!v.ok) process.exit(1); console.log(\'build ok:\', v.version)"',
          test: 'node -e "const v = require(\'./app.js\'); if (!v.ok) process.exit(1); console.log(\'test ok:\', v.version)"',
        },
      }),
      'app.js': 'module.exports = { version: "OLD_STABLE_V1", ok: true };\n',
    });
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'v1 stable baseline']);
    const v1Commit = git(repoDir, ['rev-parse', 'HEAD']);

    // Advance `main` to V2 (CURRENT / DEVELOPMENT)
    writeFiles(repoDir, {
      'app.js': 'module.exports = { version: "CURRENT_DEV_V2", ok: true };\n',
      'feature.js': 'module.exports = { feature: "new-dev-module" };\n',
    });
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'v2 development feature']);
    const v2Commit = git(repoDir, ['rev-parse', 'HEAD']);

    const project = await engine.projects.connectLocalProject({ localPath: repoDir, name: 'two-state-demo' });
    const target = { projectId: project.id, projectName: project.name, repoPath: project.localPath };

    // =========================================================================
    // VM-TEST 1 (Audit B): Docker isolation is the default; NEVER silently falls back to host!
    // =========================================================================
    console.log('VM-TEST 1: Docker-isolated verification by default (BLOCKED when Docker unavailable; zero silent host fallback)...');
    if (!engine.processManager.sandboxAvailable) {
      const blockedDocker = await engine.versions.verifyCommitInWorktree(repoDir, v1Commit);
      assert.equal(blockedDocker.verdict, 'BLOCKED', 'Must return BLOCKED when Docker unavailable and local not approved');
      assert.equal(blockedDocker.passed, false);
      assert.equal(blockedDocker.buildStatus, 'BLOCKED');
      assert.equal(blockedDocker.testStatus, 'BLOCKED');

      // Requesting trusted_local WITHOUT allowTrustedLocalVerification MUST ALSO block!
      const blockedUnapprovedLocal = await engine.versions.verifyCommitInWorktree(repoDir, v1Commit, {
        verificationMode: 'trusted_local',
        allowTrustedLocalVerification: false,
      });
      assert.equal(blockedUnapprovedLocal.verdict, 'BLOCKED');
      assert.equal(blockedUnapprovedLocal.passed, false);
    }
    // Verify hardened Docker command spec includes CPU, memory, PID, cap-drop, and --network none restrictions
    const dockerSpec = engine.dockerSandbox.buildSandboxRunArgs({
      command: 'npm',
      args: ['test'],
      cwd: repoDir,
      networkMode: 'none',
    });
    assert.ok(dockerSpec.dockerArgs.includes('--network') && dockerSpec.dockerArgs.includes('none'));
    assert.ok(dockerSpec.dockerArgs.includes('--memory') && dockerSpec.dockerArgs.includes('512m'));
    assert.ok(dockerSpec.dockerArgs.includes('--cpus') && dockerSpec.dockerArgs.includes('1'));
    assert.ok(dockerSpec.dockerArgs.includes('--pids-limit') && dockerSpec.dockerArgs.includes('256'));
    assert.ok(dockerSpec.dockerArgs.includes('--cap-drop') && dockerSpec.dockerArgs.includes('ALL'));
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 2 (Audit A): Fail-closed verification — missing package.json, missing scripts, skipped tests NEVER PASS!
    // =========================================================================
    console.log('VM-TEST 2: Fail-closed verification (missing package.json, missing build/test scripts, skipped tests -> BLOCKED/NOT_RUN)...');
    // 2a. Skipped tests (runTests: false) -> NOT_RUN, passed=false!
    const skippedTestsRes = await engine.versions.verifyCommitInWorktree(repoDir, v1Commit, {
      runTests: false,
      allowTrustedLocalVerification: true,
    });
    assert.equal(skippedTestsRes.verdict, 'NOT_RUN');
    assert.equal(skippedTestsRes.passed, false);
    assert.equal(skippedTestsRes.buildStatus, 'PASS');
    assert.equal(skippedTestsRes.testStatus, 'NOT_RUN');

    // 2b. Missing test script -> BLOCKED, passed=false!
    const missingScriptRepo = path.join(tempRoot, 'missing-scripts-repo');
    fs.mkdirSync(missingScriptRepo, { recursive: true });
    git(missingScriptRepo, ['init', '-b', 'main']);
    git(missingScriptRepo, ['config', 'user.email', 'dev@vibeci.local']);
    git(missingScriptRepo, ['config', 'user.name', 'VibeCI Dev']);
    writeFiles(missingScriptRepo, {
      'package.json': JSON.stringify({ name: 'no-test', scripts: { build: 'node -e "console.log(1)"' } }),
    });
    git(missingScriptRepo, ['add', '.']);
    git(missingScriptRepo, ['commit', '-m', 'missing test script']);
    const missTestVer = await engine.versions.verifyCommitInWorktree(missingScriptRepo, 'HEAD', {
      allowTrustedLocalVerification: true,
    });
    assert.equal(missTestVer.verdict, 'BLOCKED');
    assert.equal(missTestVer.passed, false);
    assert.equal(missTestVer.testStatus, 'NOT_CONFIGURED');

    // 2c. Missing package.json -> BLOCKED, passed=false!
    const noPkgRepo = path.join(tempRoot, 'no-pkg-repo');
    fs.mkdirSync(noPkgRepo, { recursive: true });
    git(noPkgRepo, ['init', '-b', 'main']);
    git(noPkgRepo, ['config', 'user.email', 'dev@vibeci.local']);
    git(noPkgRepo, ['config', 'user.name', 'VibeCI Dev']);
    writeFiles(noPkgRepo, { 'README.md': '# Empty\n' });
    git(noPkgRepo, ['add', '.']);
    git(noPkgRepo, ['commit', '-m', 'no package.json']);
    const noPkgVer = await engine.versions.verifyCommitInWorktree(noPkgRepo, 'HEAD', {
      allowTrustedLocalVerification: true,
    });
    assert.equal(noPkgVer.verdict, 'BLOCKED');
    assert.equal(noPkgVer.passed, false);
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 3 (Audit A & E): Initialize OLD / STABLE with real PASS verification & protect existing STABLE!
    // =========================================================================
    console.log('VM-TEST 3: Initialize OLD / STABLE at V1 (real PASS) & refuse accidental overwrite of existing STABLE...');
    const initRes = await engine.versions.initializeTwoState(target, {
      stableCommit: v1Commit,
      verifyBeforePin: true,
      runTests: true,
      allowTrustedLocalVerification: true,
    });
    assert.equal(initRes.verification?.verdict, 'PASS');
    assert.equal(initRes.verification?.passed, true);
    assert.equal(initRes.verification?.buildStatus, 'PASS');
    assert.equal(initRes.verification?.testStatus, 'PASS');
    assert.equal(initRes.verification?.dependencyIsolation, 'no_dependencies');
    assert.equal(initRes.overview.activeState, 'current_dev');
    assert.equal(initRes.overview.stableState?.commit, v1Commit);
    assert.equal(initRes.overview.stableState?.verified, true);
    assert.equal(initRes.overview.currentDevState?.commit, v2Commit);
    assert.equal(initRes.overview.comparison?.commitsAhead, 1);

    // Attempting to overwrite existing STABLE without explicit approval MUST be rejected!
    await assert.rejects(
      () =>
        engine.versions.initializeTwoState(target, {
          stableCommit: v2Commit,
          verifyBeforePin: true,
          allowTrustedLocalVerification: true,
        }),
      /Refused to overwrite existing protected branch/i
    );
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 4 (Audit C): Exact-commit TOCTOU protection (concurrent branch move aborts switch!)
    // =========================================================================
    console.log('VM-TEST 4: Exact-commit TOCTOU protection (branch moving between verify and checkout aborts safely)...');
    // Create a temporary movable branch at v2, then mutate it inside _beforeActivateHook right after verification!
    git(repoDir, ['branch', 'movable-check', v2Commit]);
    const toctouRes = await engine.versions.switchVersion(target, {
      destination: 'stable',
      approvedByUser: true,
      verifyBeforeSwitch: true,
      runTests: true,
      allowTrustedLocalVerification: true,
      _beforeActivateHook: () => {
        // Simulate concurrent mutation of `stable` to v2Commit between verification of v1 and checkout!
        git(repoDir, ['branch', '-f', 'stable', v2Commit]);
      },
    });
    assert.equal(toctouRes.ok, false);
    assert.equal(toctouRes.switched, false);
    assert.equal(toctouRes.keptPreviousActive, true);
    assert.match(toctouRes.error || '', /TOCTOU protection/i);
    assert.equal(toctouRes.record.outcome, 'blocked');
    // Restore `stable` back to v1Commit for subsequent tests
    git(repoDir, ['branch', '-f', 'stable', v1Commit]);
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 5: Reject unapproved switch & verify dirty tracked + untracked + ignored .vibeci data protection
    // =========================================================================
    console.log('VM-TEST 5: Switch to OLD / STABLE protecting tracked, untracked, and ignored .vibeci user data...');
    await assert.rejects(
      () => engine.versions.switchVersion(target, { destination: 'stable', approvedByUser: false }),
      /approval/i
    );

    fs.writeFileSync(path.join(repoDir, 'app.js'), 'module.exports = { version: "UNCOMMITTED_EDIT", ok: true };\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'scratch-notes.txt'), 'MY_UNTRACKED_DEVELOPER_NOTES', 'utf8');
    const userDataFile = path.join(repoDir, '.vibeci', 'user-data.txt');
    fs.mkdirSync(path.dirname(userDataFile), { recursive: true });
    fs.writeFileSync(userDataFile, 'PRESERVED_IGNORED_USER_DATA_999', 'utf8');

    const switchStable = await engine.versions.switchVersion(target, {
      destination: 'stable',
      approvedByUser: true,
      reason: 'Restore verified OLD / STABLE V1',
      verifyBeforeSwitch: true,
      runTests: true,
      allowTrustedLocalVerification: true,
    });
    assert.equal(switchStable.ok, true);
    assert.equal(switchStable.switched, true);
    assert.equal(switchStable.overview.activeState, 'old_stable');
    assert.equal(switchStable.overview.currentBranch, 'stable');
    assert.equal(switchStable.overview.currentCommit, v1Commit);
    assert.ok(switchStable.record.checkpointRef?.startsWith('recovery/cp-'));
    assert.ok(switchStable.record.checkpointPatchPath && fs.existsSync(switchStable.record.checkpointPatchPath));
    // Verify untracked file was backed up in `.vibeci/recovery/`!
    const backupUntracked = path.join(path.dirname(switchStable.record.checkpointPatchPath), 'untracked', 'scratch-notes.txt');
    assert.ok(fs.existsSync(backupUntracked), 'Untracked developer files must be backed up in recovery folder');
    assert.equal(fs.readFileSync(backupUntracked, 'utf8'), 'MY_UNTRACKED_DEVELOPER_NOTES');
    // Complete OLD / STABLE tree restored & ignored `.vibeci/` untouched
    assert.ok(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8').includes('OLD_STABLE_V1'));
    assert.equal(fs.existsSync(path.join(repoDir, 'feature.js')), false);
    assert.equal(fs.readFileSync(userDataFile, 'utf8'), 'PRESERVED_IGNORED_USER_DATA_999');
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 6: Broken CURRENT commit rejected for both switch & promotion; STABLE stays active!
    // =========================================================================
    console.log('VM-TEST 6: Broken CURRENT commit fails verification -> blocks switch AND promotion, preserves STABLE...');
    const toMain = await engine.versions.switchVersion(target, {
      destination: 'current',
      approvedByUser: true,
      verifyBeforeSwitch: true,
      runTests: true,
      allowTrustedLocalVerification: true,
    });
    assert.equal(toMain.ok, true);
    assert.equal(toMain.overview.currentBranch, 'main');

    writeFiles(repoDir, { 'app.js': 'module.exports = { version: "BROKEN_V3", ok: false };\n' });
    git(repoDir, ['add', 'app.js']);
    git(repoDir, ['commit', '-m', 'v3 broken commit']);
    const v3Broken = git(repoDir, ['rev-parse', 'HEAD']);

    // Updating main NEVER overwrites protected stable!
    assert.equal((await engine.versions.getVersionOverview(target)).stableState?.commit, v1Commit);

    // Promote broken v3 -> MUST FAIL!
    const badPromo = await engine.versions.promoteToStable(target, {
      sourceRef: 'main',
      approvedByUser: true,
      allowTrustedLocalVerification: true,
    });
    assert.equal(badPromo.ok, false);
    assert.equal(badPromo.promoted, false);
    assert.equal(badPromo.verification?.verdict, 'FAIL');
    assert.equal(badPromo.overview.stableState?.commit, v1Commit);

    // Switch back to verified STABLE, then verify switching to broken CURRENT fails and keeps STABLE active!
    const backStable = await engine.versions.switchVersion(target, {
      destination: 'stable',
      approvedByUser: true,
      allowTrustedLocalVerification: true,
    });
    assert.equal(backStable.ok, true);

    const failSwitch = await engine.versions.switchVersion(target, {
      destination: 'current',
      approvedByUser: true,
      allowTrustedLocalVerification: true,
    });
    assert.equal(failSwitch.ok, false);
    assert.equal(failSwitch.switched, false);
    assert.equal(failSwitch.keptPreviousActive, true);
    assert.equal(failSwitch.verification?.verdict, 'FAIL');
    assert.equal(failSwitch.overview.currentBranch, 'stable');
    assert.equal(failSwitch.overview.currentCommit, v1Commit);
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 7: Authorized Emergency Recovery Override -> logs explicit warning & audit record
    // =========================================================================
    console.log('VM-TEST 7: Authorized Emergency Recovery Override switches to broken dev branch to fix it + audits override...');
    const emergencyRes = await engine.versions.switchVersion(target, {
      destination: 'current',
      approvedByUser: true,
      emergencyRecoveryOverride: true,
      reason: 'Authorized emergency checkout of broken main to apply hotfix',
    });
    assert.equal(emergencyRes.ok, true);
    assert.equal(emergencyRes.overview.currentBranch, 'main');
    assert.equal(emergencyRes.overview.currentCommit, v3Broken);
    assert.equal(emergencyRes.record.action, 'emergency_recovery');
    assert.equal(emergencyRes.record.verificationStatus, 'NOT_RUN');
    assert.match(emergencyRes.record.verificationSummary, /EMERGENCY RECOVERY OVERRIDE/i);
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 8 (Audit F): Verified Promotion to STABLE with collision-safe verified recovery tag + TOCTOU guard
    // =========================================================================
    console.log('VM-TEST 8: Verified promotion of fixed V4 to STABLE archives V1 under verified collision-safe recovery tag...');
    writeFiles(repoDir, { 'app.js': 'module.exports = { version: "FIXED_V4", ok: true };\n' });
    git(repoDir, ['add', 'app.js']);
    git(repoDir, ['commit', '-m', 'v4 fixed and passing']);
    const v4Commit = git(repoDir, ['rev-parse', 'HEAD']);

    const promo = await engine.versions.promoteToStable(target, {
      sourceRef: 'main',
      approvedByUser: true,
      reason: 'Promote verified V4 to STABLE',
      allowTrustedLocalVerification: true,
    });
    assert.equal(promo.ok, true);
    assert.equal(promo.promoted, true);
    assert.equal(promo.verification?.verdict, 'PASS');
    assert.equal(promo.overview.stableState?.commit, v4Commit);
    assert.ok(promo.previousStableTag && /^recovery\/prev-stable-\d{14}-[a-f0-9]{8}$/.test(promo.previousStableTag));
    assert.equal(git(repoDir, ['rev-parse', `${promo.previousStableTag}^{commit}`]), v1Commit);
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 9 (Audit F): Safe Undo verifies target before reverting (blocks without Docker/approval; passes when verified)
    // =========================================================================
    console.log('VM-TEST 9: Safe Undo verifies target before reverting + supports authorized emergency undo...');
    // Switch to stable so previousActive = main (v4Commit)
    const goStable = await engine.versions.switchVersion(target, {
      destination: 'stable',
      approvedByUser: true,
      allowTrustedLocalVerification: true,
    });
    assert.equal(goStable.ok, true);

    if (!engine.processManager.sandboxAvailable) {
      // Undo WITHOUT allowTrustedLocalVerification & WITHOUT emergencyRecoveryOverride MUST block!
      const blockedUndo = await engine.versions.undoLastSwitch(target, { approvedByUser: true });
      assert.equal(blockedUndo.ok, false);
      assert.equal(blockedUndo.verification?.verdict, 'BLOCKED');
      assert.equal(blockedUndo.overview.currentBranch, 'stable');
    }

    // Verified Undo with explicit local verification approval -> succeeds!
    const verifiedUndo = await engine.versions.undoLastSwitch(target, {
      approvedByUser: true,
      allowTrustedLocalVerification: true,
    });
    assert.equal(verifiedUndo.ok, true);
    assert.equal(verifiedUndo.verification?.verdict, 'PASS');
    assert.equal(verifiedUndo.overview.currentBranch, 'main');

    // Verify MCP tools still work cleanly
    const mcpOverview = (await handleMcpToolCall(engine, 'get_version_overview', { projectId: project.id })) as any;
    assert.equal(mcpOverview.isGitRepo, true);
    assert.equal(mcpOverview.stableState.commit, v4Commit);
    assert.ok(mcpOverview.switchHistory.length >= 7);

    const mcpCp = (await handleMcpToolCall(engine, 'create_recovery_checkpoint', {
      projectId: project.id,
      reason: 'MCP safety checkpoint',
    })) as any;
    assert.ok(/^recovery\/cp-\d{14}-[a-f0-9]{8}$/.test(mcpCp.checkpointRef));
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 10 (Audit G): Dependency isolation (NEVER shares host node_modules via symlink!)
    // =========================================================================
    console.log('VM-TEST 10: Dependency isolation verifies worktree does NOT inherit host node_modules symlink...');
    const hostNodeModules = path.join(repoDir, 'node_modules', 'poison-pkg');
    fs.mkdirSync(hostNodeModules, { recursive: true });
    fs.writeFileSync(path.join(hostNodeModules, 'index.js'), 'module.exports = "HOST_POISON";\n', 'utf8');
    writeFiles(repoDir, {
      '.gitignore': '.vibeci/\nnode_modules/\n',
      'package.json': JSON.stringify({
        name: 'iso-dep-check',
        version: '1.0.0',
        scripts: {
          build: 'node -e "const fs=require(\'node:fs\'); if(fs.existsSync(\'node_modules/poison-pkg\')) { console.error(\'LEAKED HOST NODE_MODULES\'); process.exit(1); } console.log(\'clean isolated worktree\')"',
          test: 'node -e "const fs=require(\'node:fs\'); if(fs.existsSync(\'node_modules/poison-pkg\')) process.exit(1); console.log(\'test clean\')"',
        },
      }),
    });
    git(repoDir, ['add', '.gitignore', 'package.json']);
    git(repoDir, ['commit', '-m', 'v5 verify zero shared node_modules']);
    const isoVer = await engine.versions.verifyCommitInWorktree(repoDir, 'HEAD', {
      allowTrustedLocalVerification: true,
    });
    assert.equal(isoVer.verdict, 'PASS', 'Worktree MUST NOT contain host node_modules symlink/junction');
    assert.equal(isoVer.dependencyIsolation, 'no_dependencies');
    console.log('  PASS');

    console.log('\n✅ ALL 10 PRODUCTION-HARDENED VERSION MANAGER E2E TESTS PASSED!');
  } finally {
    await engine.shutdown();
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ VERSION MANAGER E2E TEST FAILED:', err);
    process.exit(1);
  });
