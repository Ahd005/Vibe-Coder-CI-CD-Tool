import React, { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  CheckCircle2,
  GitBranch,
  History,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Tag,
} from 'lucide-react';
import { apiRequest } from '../api';
import { statusPill } from './DashboardPage';

export function VersionManagerPage({
  activeProject,
  onNotify,
  onRefresh,
}: {
  activeProject: any;
  onNotify: (msg: string, kind?: 'ok' | 'err') => void;
  onRefresh: () => Promise<void>;
}) {
  const [scope, setScope] = useState<'project' | 'self'>(activeProject ? 'project' : 'self');
  const [overview, setOverview] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState<null | {
    kind: 'switch_stable' | 'switch_current' | 'switch_commit' | 'promote_stable' | 'undo';
    label: string;
    destinationCommit: string;
    destinationRef: string;
  }>(null);
  const [reason, setReason] = useState('');
  const [allowLocalVerify, setAllowLocalVerify] = useState(false);
  const [emergencyOverride, setEmergencyOverride] = useState(false);
  const [lastVerification, setLastVerification] = useState<any>(null);
  const [initCommit, setInitCommit] = useState('');

  const apiBase = scope === 'self' || !activeProject ? '/api/system/versions' : `/api/projects/${activeProject.id}/versions`;

  const load = async () => {
    try {
      const res = await apiRequest(apiBase);
      setOverview(res.overview);
      if (res.overview?.recentCommits?.[0]?.commit && !initCommit) {
        setInitCommit(res.overview.recentCommits[0].commit);
      }
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  useEffect(() => {
    if (!activeProject && scope === 'project') setScope('self');
  }, [activeProject?.id]);

  useEffect(() => {
    void load();
  }, [scope, activeProject?.id]);

  const createCheckpoint = async () => {
    setBusy(true);
    try {
      const res = await apiRequest(`${apiBase}/checkpoint`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() || 'Manual recovery checkpoint' }),
      });
      await load();
      onNotify(`Recovery checkpoint created: ${res.checkpoint.checkpointRef}`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const initializeStable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!initCommit.trim() || scope === 'self') return;
    setBusy(true);
    try {
      const res = await apiRequest(`${apiBase}/init`, {
        method: 'POST',
        body: JSON.stringify({
          stableCommit: initCommit.trim(),
          verifyBeforePin: true,
          runTests: true,
          allowTrustedLocalVerification: allowLocalVerify,
          approvedByUser: true,
        }),
      });
      setOverview(res.overview);
      if (res.verification) setLastVerification(res.verification);
      onNotify(`Pinned protected OLD / STABLE state at ${initCommit.slice(0, 7)}.`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const verifyRef = async (ref: string) => {
    setBusy(true);
    try {
      const res = await apiRequest(`${apiBase}/verify`, {
        method: 'POST',
        body: JSON.stringify({
          targetRef: ref,
          runTests: true,
          allowTrustedLocalVerification: allowLocalVerify,
        }),
      });
      setLastVerification(res.verification);
      onNotify(res.verification.summary, res.verification.verdict === 'PASS' ? 'ok' : 'err');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const executeConfirmedAction = async () => {
    if (!pendingAction) return;
    setBusy(true);
    try {
      let res: any;
      if (pendingAction.kind === 'promote_stable') {
        res = await apiRequest(`${apiBase}/promote-stable`, {
          method: 'POST',
          body: JSON.stringify({
            sourceRef: pendingAction.destinationRef,
            approvedByUser: true,
            reason: reason.trim() || `Promote ${pendingAction.destinationRef} to STABLE`,
            runTests: true,
            allowTrustedLocalVerification: allowLocalVerify,
          }),
        });
      } else if (pendingAction.kind === 'undo') {
        res = await apiRequest(`${apiBase}/undo`, {
          method: 'POST',
          body: JSON.stringify({
            approvedByUser: true,
            allowTrustedLocalVerification: allowLocalVerify,
            emergencyRecoveryOverride: emergencyOverride,
          }),
        });
      } else {
        const destination =
          pendingAction.kind === 'switch_stable'
            ? 'stable'
            : pendingAction.kind === 'switch_current'
            ? 'current'
            : 'commit';
        res = await apiRequest(`${apiBase}/switch`, {
          method: 'POST',
          body: JSON.stringify({
            destination,
            commitHash: destination === 'commit' ? pendingAction.destinationCommit : undefined,
            expectedCommit: pendingAction.destinationCommit,
            approvedByUser: true,
            reason: reason.trim() || pendingAction.label,
            verifyBeforeSwitch: !emergencyOverride,
            runTests: !emergencyOverride,
            allowTrustedLocalVerification: allowLocalVerify,
            emergencyRecoveryOverride: emergencyOverride,
          }),
        });
      }

      if (res.verification) setLastVerification(res.verification);
      if (res.overview) setOverview(res.overview);
      setPendingAction(null);
      setEmergencyOverride(false);
      setReason('');
      await onRefresh();

      if (res.ok) {
        onNotify(
          res.promoted
            ? `Promoted ${pendingAction.destinationRef} to protected OLD / STABLE state.`
            : `Switched cleanly to ${pendingAction.destinationRef} (checkpoint saved: ${res.record?.checkpointRef ?? 'recorded'}).`,
          'ok'
        );
      } else {
        onNotify(`Switch aborted — previous active version kept untouched. ${res.error || ''}`, 'err');
      }
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Version manager</h1>
          <p>
            Permanent two-state version control: keep a protected OLD / STABLE snapshot alongside CURRENT / DEVELOPMENT, verify in an isolated worktree before switching, and back up uncommitted changes automatically.
          </p>
        </div>
        <div className="row">
          {activeProject && (
            <div className="segmented" role="group" aria-label="Repository target">
              <button
                type="button"
                className={scope === 'project' ? 'active' : ''}
                onClick={() => { setScope('project'); setPendingAction(null); }}
              >
                Project ({activeProject.name})
              </button>
              <button
                type="button"
                className={scope === 'self' ? 'active' : ''}
                onClick={() => { setScope('self'); setPendingAction(null); }}
              >
                VibeCI Platform
              </button>
            </div>
          )}
          <button type="button" className="btn" disabled={busy} onClick={() => void createCheckpoint()}>
            <Tag size={14} /> Checkpoint now
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void load()}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      {!overview ? (
        <div className="card muted">Loading Git version state...</div>
      ) : !overview.isGitRepo ? (
        <div className="card">
          <h2>Not a Git repository</h2>
          <p className="muted" style={{ margin: 0 }}>
            {overview.repoPath} is not initialized as a Git repository. Two-state version switching uses immutable Git branches and recovery checkpoints instead of destructive file copying.
          </p>
        </div>
      ) : (
        <>
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <span className="muted">Active working tree:</span>
              <strong className="mono">{overview.currentBranch || 'detached HEAD'}</strong>
              <span className="mono muted">@ {overview.currentShortCommit}</span>
              {statusPill(
                overview.activeState === 'old_stable'
                  ? 'passed'
                  : overview.activeState === 'current_dev'
                  ? 'running'
                  : 'warning'
              )}
              <span className="spacer" />
              {overview.canUndo && overview.previousActive && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() =>
                    setPendingAction({
                      kind: 'undo',
                      label: `Return to previous active version (${overview.previousActive.branch || overview.previousActive.commit.slice(0, 7)})`,
                      destinationCommit: overview.previousActive.commit,
                      destinationRef: overview.previousActive.branch || overview.previousActive.commit.slice(0, 7),
                    })
                  }
                >
                  <RotateCcw size={14} /> Return to previous ({overview.previousActive.branch || overview.previousActive.commit.slice(0, 7)})
                </button>
              )}
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              <ShieldCheck size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              {overview.dataProtectionNote}
            </p>
            {overview.hasUncommittedChanges && (
              <div className="banner-warn">
                <strong>{overview.dirtyFiles.length} uncommitted file(s) detected.</strong> Before any switch, VibeCI creates a verified recovery tag, backs up tracked diffs + untracked files, and stashes cleanly before checkout.
              </div>
            )}
            <div className="row" style={{ flexWrap: 'wrap', fontSize: 13 }}>
              <span className="muted">Verification isolation:</span>
              {overview.dockerAvailable ? statusPill('isolated_ready') : statusPill('blocked')}
              {!overview.dockerAvailable && (
                <label className="row" style={{ gap: 6, cursor: 'pointer', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={allowLocalVerify}
                    onChange={(e) => setAllowLocalVerify(e.target.checked)}
                  />
                  <span>Approve <code>trusted_local</code> host verification (Docker unavailable — not container-isolated)</span>
                </label>
              )}
            </div>
          </div>

          {/* TWO-STATE SPLIT: OLD / STABLE vs CURRENT / DEVELOPMENT */}
          <div className="grid-2">
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="row">
                <h2><ShieldCheck size={16} /> OLD / STABLE state</h2>
                <span className="spacer" />
                {overview.activeState === 'old_stable' ? statusPill('running') : statusPill('protected')}
              </div>
              {overview.stableState ? (
                <>
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    Protected last known-good snapshot on branch <code className="mono">{overview.stableState.branch}</code>. Never overwritten automatically when development changes.
                  </p>
                  <div className="mono" style={{ fontSize: 13 }}>
                    <strong>{overview.stableState.shortCommit}</strong> — {overview.stableState.subject}
                  </div>
                  <div className="row" style={{ fontSize: 12 }}>
                    <span className="muted">Verification:</span>
                    {overview.stableState.verified ? statusPill('passed') : statusPill('warning')}
                    {overview.stableState.verifiedAt && (
                      <span className="muted">{new Date(overview.stableState.verifiedAt).toLocaleString()}</span>
                    )}
                  </div>
                  <div className="row" style={{ flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy || overview.activeState === 'old_stable'}
                      onClick={() =>
                        setPendingAction({
                          kind: 'switch_stable',
                          label: 'Restore OLD / STABLE state',
                          destinationCommit: overview.stableState.commit,
                          destinationRef: overview.stableState.branch || overview.stableState.shortCommit,
                        })
                      }
                    >
                      <RotateCcw size={14} /> Restore OLD STATE
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void verifyRef(overview.stableState.branch || overview.stableState.commit)}
                    >
                      <CheckCircle2 size={14} /> Verify in worktree
                    </button>
                  </div>
                </>
              ) : (
                <form onSubmit={initializeStable} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    No protected <code>stable</code> branch exists yet for this repository. Select a commit to initialize OLD / STABLE state.
                  </p>
                  <select className="field mono" value={initCommit} onChange={(e) => setInitCommit(e.target.value)}>
                    {(overview.recentCommits ?? []).map((c: any) => (
                      <option key={c.commit} value={c.commit}>
                        {c.shortCommit} — {c.subject.slice(0, 64)}
                      </option>
                    ))}
                  </select>
                  <button type="submit" className="btn btn-primary" disabled={busy || scope === 'self'}>
                    Pin OLD / STABLE branch
                  </button>
                </form>
              )}
            </div>

            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="row">
                <h2><GitBranch size={16} /> CURRENT / DEVELOPMENT state</h2>
                <span className="spacer" />
                {overview.activeState === 'current_dev' ? statusPill('running') : statusPill('ready')}
              </div>
              {overview.currentDevState && (
                <>
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    Latest active development code on branch <code className="mono">{overview.currentDevState.branch}</code>. Editable independently from the protected stable snapshot.
                  </p>
                  <div className="mono" style={{ fontSize: 13 }}>
                    <strong>{overview.currentDevState.shortCommit}</strong> — {overview.currentDevState.subject}
                  </div>
                  {overview.comparison && (
                    <div className="muted" style={{ fontSize: 12 }}>
                      Diff vs STABLE: <strong>+{overview.comparison.commitsAhead}</strong> commit(s) ahead,{' '}
                      <strong>{overview.comparison.filesChanged}</strong> file(s) changed (+{overview.comparison.insertions} / -{overview.comparison.deletions})
                    </div>
                  )}
                  <div className="row" style={{ flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy || overview.activeState === 'current_dev'}
                      onClick={() =>
                        setPendingAction({
                          kind: 'switch_current',
                          label: 'Switch to CURRENT / DEVELOPMENT state',
                          destinationCommit: overview.currentDevState.commit,
                          destinationRef: overview.currentDevState.branch || overview.currentDevState.shortCommit,
                        })
                      }
                    >
                      <ArrowLeftRight size={14} /> Switch to CURRENT STATE
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || overview.stableState?.commit === overview.currentDevState.commit}
                      onClick={() =>
                        setPendingAction({
                          kind: 'promote_stable',
                          label: `Promote ${overview.currentDevState.branch} (${overview.currentDevState.shortCommit}) to STABLE`,
                          destinationCommit: overview.currentDevState.commit,
                          destinationRef: overview.currentDevState.branch || overview.currentDevState.shortCommit,
                        })
                      }
                    >
                      <ShieldCheck size={14} /> Promote to STABLE
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* EXPLICIT CONFIRMATION & CHECKPOINT GATE BEFORE SWITCHING */}
          {pendingAction && (
            <div className="card" style={{ borderColor: '#B45309', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <h2>Confirm version action: {pendingAction.label}</h2>
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                Source: <code className="mono">{overview.currentBranch || 'HEAD'} ({overview.currentShortCommit})</code> →
                Destination: <code className="mono">{pendingAction.destinationRef} ({pendingAction.destinationCommit.slice(0, 7)})</code>.
                VibeCI verifies exact commit identity (TOCTOU protection), runs isolated lockfile install + build + test verification ({overview.dockerAvailable ? 'Docker isolated' : allowLocalVerify ? 'trusted_local approved' : 'Docker required — BLOCKED until approved'}), creates a verified recovery checkpoint, and preserves your active version if verification fails.
              </p>
              {pendingAction.kind !== 'promote_stable' && (
                <label className="row" style={{ fontSize: 13, gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={emergencyOverride}
                    onChange={(e) => setEmergencyOverride(e.target.checked)}
                  />
                  <span><strong>Authorized Emergency Recovery Override</strong> (bypasses pre-switch build/test verification — logged in security audit)</span>
                </label>
              )}
              {!overview.dockerAvailable && !allowLocalVerify && !emergencyOverride && (
                <div className="banner-warn">
                  Docker is unavailable on this host. Verification will return <strong>BLOCKED</strong> unless you explicitly check the <code>trusted_local</code> approval above.
                </div>
              )}
              <div className="row">
                <input
                  className="input"
                  style={{ flex: 1 }}
                  placeholder="Optional reason for audit log (e.g. Emergency rollback after regression)"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void executeConfirmedAction()}>
                  {busy ? 'Verifying & switching...' : 'Confirm & execute'}
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => setPendingAction(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {lastVerification && (
            <div className="card">
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <h2>Latest isolated worktree verification</h2>
                <span className="spacer" />
                {statusPill(lastVerification.verdict || (lastVerification.passed ? 'PASS' : 'FAIL'))}
                <span className="muted mono" style={{ fontSize: 12 }}>
                  mode={lastVerification.executionModeUsed} · deps={lastVerification.dependencyIsolation} · build={lastVerification.buildStatus} · test={lastVerification.testStatus}
                </span>
              </div>
              <p className="muted" style={{ margin: '6px 0', fontSize: 13 }}>{lastVerification.summary}</p>
              {lastVerification.warnings?.length > 0 && (
                <div className="banner-warn" style={{ marginBottom: 8 }}>
                  {lastVerification.warnings.join(' | ')}
                </div>
              )}
              {lastVerification.logs && (
                <pre className="log-box" style={{ maxHeight: 180 }}>{lastVerification.logs}</pre>
              )}
            </div>
          )}

          {/* RECOVERY TAGS & MILESTONES */}
          {overview.recoveryTags?.length > 0 && (
            <div className="card">
              <h2><Tag size={16} /> Immutable recovery snapshots & milestones ({overview.recoveryTags.length})</h2>
              <table className="table">
                <thead>
                  <tr>
                    <th>Tag / Checkpoint</th>
                    <th>Commit</th>
                    <th>Message</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.recoveryTags.slice(0, 12).map((t: any) => (
                    <tr key={t.name}>
                      <td className="mono">{t.name}</td>
                      <td className="mono muted">{t.commit}</td>
                      <td className="muted">{t.subject || 'Immutable snapshot'}</td>
                      <td>
                        <button
                          type="button"
                          className="btn"
                          disabled={busy}
                          onClick={() =>
                            setPendingAction({
                              kind: 'switch_commit',
                              label: `Restore snapshot ${t.name}`,
                              destinationCommit: t.commit,
                              destinationRef: t.name,
                            })
                          }
                        >
                          Restore
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* SWITCH AUDIT HISTORY */}
          <div className="card">
            <h2><History size={16} /> Version switch audit log ({overview.switchHistory?.length ?? 0})</h2>
            {!overview.switchHistory?.length ? (
              <p className="muted" style={{ margin: 0 }}>No version switches recorded yet.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Action</th>
                    <th>From → To</th>
                    <th>Verification</th>
                    <th>Checkpoint</th>
                    <th>Outcome</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.switchHistory.map((h: any) => (
                    <tr key={h.id}>
                      <td className="muted" style={{ fontSize: 12 }}>{new Date(h.createdAt).toLocaleString()}</td>
                      <td className="mono">{h.action}</td>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {h.fromCommit.slice(0, 7)} → {h.toCommit.slice(0, 7)}
                      </td>
                      <td>{statusPill(h.verificationStatus)}</td>
                      <td className="mono muted" style={{ fontSize: 12 }}>{h.checkpointRef || '—'}</td>
                      <td>{statusPill(h.outcome)}</td>
                      <td className="muted">{h.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </>
  );
}
