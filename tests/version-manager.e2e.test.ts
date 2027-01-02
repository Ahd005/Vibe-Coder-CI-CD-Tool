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
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeci-version-mgr-'));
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
    // VM-TEST 1: Initialize protected OLD / STABLE state at V1 with isolated worktree verification
    // =========================================================================
    console.log('VM-TEST 1: Initialize protected OLD / STABLE branch at V1 with isolated worktree verification...');
    const initRes = await engine.versions.initializeTwoState(target, {
      stableCommit: v1Commit,
      verifyBeforePin: true,
      runTests: true,
    });
    assert.equal(initRes.verification?.passed, true);
    assert.equal(initRes.overview.activeState, 'current_dev');
    assert.equal(initRes.overview.stableState?.commit, v1Commit);
    assert.equal(initRes.overview.stableState?.verified, true);
    assert.equal(initRes.overview.currentDevState?.commit, v2Commit);
    assert.equal(initRes.overview.comparison?.commitsAhead, 1);
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 2: Explicit developer approval required before switching
    // =========================================================================
    console.log('VM-TEST 2: Reject unapproved version switch (explicit developer confirmation required)...');
    await assert.rejects(
      () => engine.versions.switchVersion(target, { destination: 'stable', approvedByUser: false }),
      /approval/i
    );
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 3: Switch to OLD / STABLE with uncommitted edits + recovery checkpoint + user data preserved
    // =========================================================================
    console.log('VM-TEST 3: Switch to OLD / STABLE with automatic dirty checkpoint & .vibeci user data separation...');
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'module.exports = { version: "UNCOMMITTED_EDIT", ok: true };\n', 'utf8');
    const userDataFile = path.join(repoDir, '.vibeci', 'user-data.txt');
    fs.mkdirSync(path.dirname(userDataFile), { recursive: true });
    fs.writeFileSync(userDataFile, 'PRESERVED_USER_DATA_123', 'utf8');

    const switchStable = await engine.versions.switchVersion(target, {
      destination: 'stable',
      approvedByUser: true,
      reason: 'Emergency rollback to known-good V1',
      verifyBeforeSwitch: true,
      runTests: true,
    });
    assert.equal(switchStable.ok, true);
    assert.equal(switchStable.switched, true);
    assert.equal(switchStable.overview.activeState, 'old_stable');
    assert.equal(switchStable.overview.currentBranch, 'stable');
    assert.equal(switchStable.overview.currentCommit, v1Commit);
    assert.ok(switchStable.record.checkpointRef?.startsWith('recovery/cp-'), 'Recovery checkpoint tag must be created');
    assert.ok(
      switchStable.record.checkpointPatchPath && fs.existsSync(switchStable.record.checkpointPatchPath),
      'Uncommitted diff patch must be backed up before switching'
    );

    // Complete code snapshot actually restored (v1 code back, v2 feature.js absent)
    assert.ok(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8').includes('OLD_STABLE_V1'));
    assert.equal(fs.existsSync(path.join(repoDir, 'feature.js')), false, 'Restoring OLD / STABLE must restore complete old snapshot');
    // User data in .vibeci/ MUST remain untouched
    assert.equal(fs.readFileSync(userDataFile, 'utf8'), 'PRESERVED_USER_DATA_123');
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 4: Broken CURRENT commit fails worktree verification -> keeps OLD / STABLE active!
    // =========================================================================
    console.log('VM-TEST 4: Broken CURRENT commit fails worktree verification -> keeps previous STABLE active untouched...');
    // Switch to main, commit a broken build, then switch back to stable
    const toMain = await engine.versions.switchVersion(target, {
      destination: 'current',
      approvedByUser: true,
      verifyBeforeSwitch: true,
      runTests: true,
    });
    assert.equal(toMain.ok, true);
    assert.equal(toMain.overview.currentBranch, 'main');
    assert.equal(fs.existsSync(path.join(repoDir, 'feature.js')), true);

    writeFiles(repoDir, {
      'app.js': 'module.exports = { version: "BROKEN_V3", ok: false };\n',
    });
    git(repoDir, ['add', 'app.js']);
    git(repoDir, ['commit', '-m', 'v3 broken commit']);
    const v3Broken = git(repoDir, ['rev-parse', 'HEAD']);

    // Verify updating `main` NEVER moved protected `stable`!
    const afterBrokenCommit = await engine.versions.getVersionOverview(target);
    assert.equal(afterBrokenCommit.stableState?.commit, v1Commit, 'Updating main MUST NEVER overwrite protected stable branch');

    // Move active tree to stable first
    const backToStable = await engine.versions.switchVersion(target, {
      destination: 'stable',
      approvedByUser: true,
      verifyBeforeSwitch: true,
    });
    assert.equal(backToStable.ok, true);

    // Attempt switching to broken CURRENT (v3) -> MUST abort before touching active working tree!
    const failSwitch = await engine.versions.switchVersion(target, {
      destination: 'current',
      approvedByUser: true,
      verifyBeforeSwitch: true,
      runTests: true,
    });
    assert.equal(failSwitch.ok, false);
    assert.equal(failSwitch.switched, false);
    assert.equal(failSwitch.keptPreviousActive, true);
    assert.equal(failSwitch.verification?.passed, false);
    assert.equal(failSwitch.overview.currentBranch, 'stable', 'Active tree must stay on stable when target fails verification');
    assert.equal(failSwitch.overview.currentCommit, v1Commit);
    assert.ok(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8').includes('OLD_STABLE_V1'));
    assert.equal(failSwitch.record.outcome, 'failed');
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 5: Fix main -> Promote verified V4 to STABLE (preserves old V1 stable tag!)
    // =========================================================================
    console.log('VM-TEST 5: Promote verified commit to STABLE & preserve previous STABLE under immutable recovery tag...');
    // Switch to main with emergency override (to fix the bug on dev), commit fix V4
    await engine.versions.switchVersion(target, {
      destination: 'current',
      approvedByUser: true,
      verifyBeforeSwitch: false,
      reason: 'Checkout main to fix broken commit',
    });
    writeFiles(repoDir, {
      'app.js': 'module.exports = { version: "FIXED_V4", ok: true };\n',
    });
    git(repoDir, ['add', 'app.js']);
    git(repoDir, ['commit', '-m', 'v4 fixed and passing']);
    const v4Commit = git(repoDir, ['rev-parse', 'HEAD']);
    assert.notEqual(v4Commit, v3Broken);

    const promo = await engine.versions.promoteToStable(target, {
      sourceRef: 'main',
      approvedByUser: true,
      reason: 'Promote verified V4 to stable',
      verifyBeforePromote: true,
      runTests: true,
    });
    assert.equal(promo.ok, true);
    assert.equal(promo.promoted, true);
    assert.equal(promo.overview.stableState?.commit, v4Commit);
    assert.ok(promo.previousStableTag?.startsWith('recovery/prev-stable-'), 'Previous stable must be archived as immutable tag');
    assert.equal(git(repoDir, ['rev-parse', `${promo.previousStableTag}^{commit}`]), v1Commit);
    console.log('  PASS');

    // =========================================================================
    // VM-TEST 6: Instant Undo (Return to Previous Active) & MCP Version Tools
    // =========================================================================
    console.log('VM-TEST 6: Instant Undo (Return to Previous Active) & MCP version control tools...');
    // Currently on main; switch to stable, then undo immediately back to main!
    await engine.versions.switchVersion(target, { destination: 'stable', approvedByUser: true, verifyBeforeSwitch: true });
    assert.equal((await engine.versions.getVersionOverview(target)).currentBranch, 'stable');

    const undoRes = await engine.versions.undoLastSwitch(target, { approvedByUser: true });
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.overview.currentBranch, 'main');

    const mcpOverview = (await handleMcpToolCall(engine, 'get_version_overview', { projectId: project.id })) as any;
    assert.equal(mcpOverview.isGitRepo, true);
    assert.equal(mcpOverview.stableState.commit, v4Commit);
    assert.ok(mcpOverview.switchHistory.length >= 5, 'All switch attempts and promotions must be audited');

    const mcpCp = (await handleMcpToolCall(engine, 'create_recovery_checkpoint', {
      projectId: project.id,
      reason: 'MCP safety checkpoint',
    })) as any;
    assert.ok(mcpCp.checkpointRef.startsWith('recovery/cp-'));
    console.log('  PASS');

    console.log('\n✅ ALL 6 TWO-STATE VERSION CONTROL & RECOVERY E2E TESTS PASSED!');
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
