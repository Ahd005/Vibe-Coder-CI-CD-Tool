import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

interface WorkerMessage {
  id: number;
  op: 'init' | 'get' | 'all' | 'run' | 'transaction' | 'backup' | 'quickCheck' | 'integrityCheck' | 'close';
  sql?: string;
  params?: unknown[];
  ops?: Array<{ sql: string; params?: unknown[] }>;
  destPath?: string;
}

const dbPath: string = workerData.dbPath;
const backupDir: string = workerData.backupDir;
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
fs.mkdirSync(backupDir, { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA synchronous = NORMAL;');

function tableExists(name: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) as
    | { name?: string }
    | undefined;
  return Boolean(row?.name);
}

function addColumnIfMissing(table: string, column: string, definition: string): void {
  if (!tableExists(table)) return;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function createSafeSqliteBackup(destPath: string): string {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
  // VACUUM INTO safely snapshots the database including WAL state into a standalone consistent SQLite file
  db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
  const stat = fs.statSync(destPath);
  if (stat.size <= 0) {
    throw new Error(`Backup verification failed: ${destPath} is empty`);
  }
  // Verify backup file integrity independently
  const verifyDb = new DatabaseSync(destPath);
  try {
    const check = verifyDb.prepare('PRAGMA quick_check').get() as { quick_check?: string };
    if (check?.quick_check !== 'ok') {
      throw new Error(`Backup verification failed: quick_check returned ${check?.quick_check}`);
    }
  } finally {
    verifyDb.close();
  }
  return destPath;
}

const MIGRATIONS: Array<{ version: number; description: string; up: () => void }> = [
  {
    version: 1,
    description: 'Initial core project, pipeline, issue, fix, and audit tables',
    up: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          source_type TEXT NOT NULL,
          local_path TEXT NOT NULL UNIQUE,
          repo_url TEXT,
          git_branch TEXT,
          git_commit TEXT,
          is_git_repo INTEGER NOT NULL DEFAULT 0,
          frontend_subdir TEXT,
          backend_subdir TEXT,
          analysis_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS pipeline_runs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          trigger_source TEXT NOT NULL,
          git_branch TEXT,
          git_commit TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          duration_ms INTEGER,
          summary TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS pipeline_stages (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
          sort_order INTEGER NOT NULL,
          name TEXT NOT NULL,
          stage_type TEXT NOT NULL,
          status TEXT NOT NULL,
          command_description TEXT NOT NULL,
          started_at TEXT,
          ended_at TEXT,
          duration_ms INTEGER,
          exit_code INTEGER,
          output_summary TEXT NOT NULL DEFAULT '',
          logs TEXT NOT NULL DEFAULT '',
          error_count INTEGER NOT NULL DEFAULT 0,
          warning_count INTEGER NOT NULL DEFAULT 0,
          suggested_next_action TEXT
        );

        CREATE TABLE IF NOT EXISTS issues (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          run_id TEXT,
          severity TEXT NOT NULL,
          category TEXT NOT NULL,
          file_path TEXT,
          line_num INTEGER,
          symbol TEXT,
          description TEXT NOT NULL,
          reproduction_steps TEXT NOT NULL,
          root_cause TEXT NOT NULL,
          production_impact TEXT NOT NULL,
          recommended_solution TEXT NOT NULL,
          suggested_fix TEXT NOT NULL,
          verification_procedure TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS fix_proposals (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          issue_id TEXT,
          source TEXT NOT NULL,
          title TEXT NOT NULL,
          explanation TEXT NOT NULL,
          file_path TEXT NOT NULL,
          search_block TEXT NOT NULL,
          replace_block TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'proposed',
          validation_run_id TEXT,
          created_at TEXT NOT NULL,
          applied_at TEXT
        );

        CREATE TABLE IF NOT EXISTS ai_configs (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          encrypted_api_key TEXT,
          masked_api_key TEXT NOT NULL DEFAULT '',
          allow_code_snippets INTEGER NOT NULL DEFAULT 0,
          allow_logs INTEGER NOT NULL DEFAULT 1,
          is_active INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
          id TEXT PRIMARY KEY,
          timestamp TEXT NOT NULL,
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          project_id TEXT,
          outcome TEXT NOT NULL,
          details TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 2,
    description: 'Non-destructive V1->V2 migration: separated deployment_attempts, releases, project_deployment_state, configs, permissions',
    up: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS project_configurations (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          execution_mode TEXT NOT NULL DEFAULT 'trusted_local',
          trusted_scripts_approved INTEGER NOT NULL DEFAULT 0,
          deployment_port INTEGER,
          test_database_url_ref TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS preview_sessions (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          execution_mode TEXT NOT NULL,
          frontend_url TEXT,
          backend_url TEXT,
          frontend_pid INTEGER,
          backend_pid INTEGER,
          isolated_db_path TEXT,
          started_at TEXT NOT NULL,
          stopped_at TEXT
        );

        CREATE TABLE IF NOT EXISTS releases (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          attempt_id TEXT NOT NULL,
          version TEXT NOT NULL,
          git_branch TEXT,
          git_commit TEXT,
          created_at TEXT NOT NULL,
          artifact_path TEXT NOT NULL,
          artifact_checksum TEXT NOT NULL,
          target TEXT NOT NULL,
          port INTEGER,
          deploy_url TEXT,
          pid INTEGER,
          config_fingerprint TEXT NOT NULL DEFAULT '',
          migration_version TEXT NOT NULL DEFAULT 'none',
          rollback_available INTEGER NOT NULL DEFAULT 1,
          health_status TEXT NOT NULL DEFAULT 'unknown',
          manifest_json TEXT NOT NULL DEFAULT '{}'
        );

        CREATE TABLE IF NOT EXISTS deployment_attempts (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
          version TEXT NOT NULL,
          git_branch TEXT,
          git_commit TEXT,
          status TEXT NOT NULL,
          target TEXT NOT NULL,
          pipeline_run_id TEXT,
          previous_active_release_id TEXT,
          artifact_path TEXT,
          artifact_checksum TEXT,
          candidate_port INTEGER,
          pid INTEGER,
          security_summary TEXT NOT NULL DEFAULT '',
          logs TEXT NOT NULL DEFAULT '',
          error_message TEXT,
          created_at TEXT NOT NULL,
          completed_at TEXT
        );

        CREATE TABLE IF NOT EXISTS project_deployment_state (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          active_release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
          current_attempt_id TEXT REFERENCES deployment_attempts(id) ON DELETE SET NULL,
          last_successful_release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
          previous_successful_release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS permission_records (
          id TEXT PRIMARY KEY,
          project_id TEXT,
          action TEXT NOT NULL,
          actor TEXT NOT NULL,
          approved INTEGER NOT NULL,
          details TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_provider_configs (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          credential_ref TEXT,
          masked_api_key TEXT NOT NULL DEFAULT '',
          allow_code_snippets INTEGER NOT NULL DEFAULT 0,
          allow_logs INTEGER NOT NULL DEFAULT 1,
          is_active INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
      `);

      // Non-destructively migrate any existing V1 `projects` into `project_configurations`
      const now = new Date().toISOString();
      const projects = db.prepare('SELECT id FROM projects').all() as Array<{ id: string }>;
      for (const p of projects) {
        db.prepare(
          `INSERT OR IGNORE INTO project_configurations (project_id, execution_mode, trusted_scripts_approved, updated_at)
           VALUES (?, 'trusted_local', 0, ?)`
        ).run(p.id, now);
      }

      // Non-destructively migrate any legacy V1 `deployments` table records into `releases`, `deployment_attempts`, and `project_deployment_state`!
      if (tableExists('deployments')) {
        const legacyRows = db
          .prepare('SELECT * FROM deployments ORDER BY deployed_at ASC')
          .all() as Array<Record<string, unknown>>;

        const byProject = new Map<string, Array<Record<string, unknown>>>();
        for (const r of legacyRows) {
          const pid = String(r.project_id);
          const list = byProject.get(pid) ?? [];
          list.push(r);
          byProject.set(pid, list);
        }

        for (const [projectId, rows] of byProject.entries()) {
          let activeReleaseId: string | null = null;
          let lastAttemptId: string | null = null;
          const successfulReleaseIds: string[] = [];

          for (const d of rows) {
            const legacyId = String(d.id);
            const attemptId = `migrated_att_${legacyId}`;
            const status = String(d.status);
            const isSuccess = status === 'succeeded' || status === 'rolled_back';
            const releaseId = isSuccess ? legacyId : null;

            if (isSuccess) {
              db.prepare(
                `INSERT OR IGNORE INTO releases (id, project_id, attempt_id, version, git_branch, git_commit, created_at,
                  artifact_path, artifact_checksum, target, port, deploy_url, pid, config_fingerprint,
                  migration_version, rollback_available, health_status, manifest_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
              ).run(
                legacyId,
                projectId,
                attemptId,
                String(d.version),
                d.git_branch ? String(d.git_branch) : null,
                d.git_commit ? String(d.git_commit) : null,
                String(d.deployed_at),
                String(d.artifact_path),
                String(d.artifact_checksum),
                String(d.target),
                d.port != null ? Number(d.port) : null,
                d.deploy_url ? String(d.deploy_url) : null,
                String(d.config_fingerprint ?? ''),
                String(d.migration_version ?? 'none'),
                Number(d.rollback_available ?? 1),
                String(d.health_status ?? 'stopped'),
                String(d.manifest_json ?? '{}')
              );
              successfulReleaseIds.push(legacyId);
              if (Number(d.is_current) === 1) {
                activeReleaseId = legacyId;
              }
            }

            db.prepare(
              `INSERT OR IGNORE INTO deployment_attempts (id, project_id, release_id, version, git_branch, git_commit,
                status, target, pipeline_run_id, previous_active_release_id, artifact_path, artifact_checksum,
                security_summary, logs, created_at, completed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              attemptId,
              projectId,
              releaseId,
              String(d.version),
              d.git_branch ? String(d.git_branch) : null,
              d.git_commit ? String(d.git_commit) : null,
              status,
              String(d.target),
              d.pipeline_run_id ? String(d.pipeline_run_id) : null,
              d.previous_successful_deployment_id ? String(d.previous_successful_deployment_id) : null,
              String(d.artifact_path),
              String(d.artifact_checksum),
              String(d.security_summary ?? ''),
              String(d.logs ?? ''),
              String(d.deployed_at),
              String(d.deployed_at)
            );
            lastAttemptId = attemptId;
          }

          const lastSucc = successfulReleaseIds[successfulReleaseIds.length - 1] ?? null;
          const prevSucc = successfulReleaseIds.length >= 2 ? successfulReleaseIds[successfulReleaseIds.length - 2] : null;
          if (!activeReleaseId) activeReleaseId = lastSucc;

          db.prepare(
            `INSERT OR REPLACE INTO project_deployment_state (project_id, active_release_id, current_attempt_id,
              last_successful_release_id, previous_successful_release_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).run(projectId, activeReleaseId, lastAttemptId, lastSucc, prevSucc, now);
        }
      }
    },
  },
  {
    version: 3,
    description: 'Deployment journal, gateway upstream columns, patch checksums, scoped permission fields, and storage mode',
    up: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS deployment_journal (
          id TEXT PRIMARY KEY,
          attempt_id TEXT NOT NULL,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          state TEXT NOT NULL,
          message TEXT NOT NULL,
          timestamp TEXT NOT NULL
        );
      `);

      addColumnIfMissing('issues', 'observed_fact', "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing('issues', 'ai_hypothesis', "TEXT NOT NULL DEFAULT ''");

      addColumnIfMissing('fix_proposals', 'backup_path', 'TEXT');
      addColumnIfMissing('fix_proposals', 'original_checksum', 'TEXT');
      addColumnIfMissing('fix_proposals', 'post_patch_checksum', 'TEXT');

      addColumnIfMissing('releases', 'upstream_port', 'INTEGER');
      addColumnIfMissing('releases', 'gateway_url', 'TEXT');
      addColumnIfMissing('releases', 'process_creation_time', 'TEXT');

      addColumnIfMissing('preview_sessions', 'backend_creation_time', 'TEXT');
      addColumnIfMissing('preview_sessions', 'frontend_creation_time', 'TEXT');

      addColumnIfMissing('ai_provider_configs', 'storage_mode', "TEXT NOT NULL DEFAULT 'os_vault'");

      addColumnIfMissing('permission_records', 'execution_mode', "TEXT NOT NULL DEFAULT 'trusted_local'");
      addColumnIfMissing('permission_records', 'executable', 'TEXT');
      addColumnIfMissing('permission_records', 'arguments', 'TEXT');
      addColumnIfMissing('permission_records', 'working_dir', 'TEXT');
      addColumnIfMissing('permission_records', 'operation_type', "TEXT NOT NULL DEFAULT 'action'");
      addColumnIfMissing('permission_records', 'scope', "TEXT NOT NULL DEFAULT 'once'");
      addColumnIfMissing('permission_records', 'expires_at', 'TEXT');
      addColumnIfMissing('permission_records', 'status', "TEXT NOT NULL DEFAULT 'approved'");
    },
  },
  {
    version: 4,
    description: 'Safe Preview Environment metadata columns on preview_sessions (never stores app business data)',
    up: () => {
      addColumnIfMissing('preview_sessions', 'lifecycle_state', "TEXT NOT NULL DEFAULT 'STOPPED'");
      addColumnIfMissing('preview_sessions', 'gateway_port', 'INTEGER');
      addColumnIfMissing('preview_sessions', 'gateway_url', 'TEXT');
      addColumnIfMissing('preview_sessions', 'sandbox_port', 'INTEGER');
      addColumnIfMissing('preview_sessions', 'workspace_dir', 'TEXT');
      addColumnIfMissing('preview_sessions', 'storage_dir', 'TEXT');
      addColumnIfMissing('preview_sessions', 'db_adapter', "TEXT NOT NULL DEFAULT 'none'");
      addColumnIfMissing('preview_sessions', 'db_isolation_verified', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing('preview_sessions', 'cleanup_status', "TEXT NOT NULL DEFAULT 'none'");
      addColumnIfMissing('preview_sessions', 'manifest_json', "TEXT NOT NULL DEFAULT '{}'");
    },
  },
  {
    version: 5,
    description: 'Browser test reports and AI Quality Agent run history',
    up: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS browser_test_reports (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          preview_session_id TEXT,
          target_url TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          report_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS quality_agent_runs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          summary TEXT NOT NULL,
          run_json TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 6,
    description: 'Universal CI/CD: ApplicationProfiles, Workflow Definitions & Runs, Local Vulnerability Cache, DAG metadata, Multi-DB refs & Offline Network Mode',
    up: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS application_profiles (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          profile_json TEXT NOT NULL,
          user_edited INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS workflow_definitions (
          id TEXT PRIMARY KEY,
          project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
          domain_pack TEXT NOT NULL DEFAULT 'generic',
          name TEXT NOT NULL,
          approved INTEGER NOT NULL DEFAULT 0,
          definition_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS workflow_runs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          workflow_id TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          result_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS local_vuln_cache (
          ecosystem TEXT PRIMARY KEY,
          updated_at TEXT NOT NULL,
          advisories_json TEXT NOT NULL
        );
      `);
      addColumnIfMissing('project_configurations', 'network_mode', "TEXT NOT NULL DEFAULT 'local'");
      addColumnIfMissing('project_configurations', 'database_refs_json', "TEXT NOT NULL DEFAULT '{}'");
      addColumnIfMissing('pipeline_stages', 'component_id', 'TEXT');
      addColumnIfMissing('pipeline_stages', 'dependencies_json', "TEXT NOT NULL DEFAULT '[]'");
      addColumnIfMissing('pipeline_runs', 'dag_json', "TEXT NOT NULL DEFAULT '[]'");
      addColumnIfMissing('pipeline_runs', 'gaps_json', "TEXT NOT NULL DEFAULT '[]'");
    },
  },
  {
    version: 7,
    description: 'Two-State Version Control Manager: protected stable vs current dev states, recovery checkpoints, and switch audit history',
    up: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS version_states (
          project_id TEXT PRIMARY KEY,
          stable_branch TEXT NOT NULL DEFAULT 'stable',
          current_branch TEXT NOT NULL DEFAULT 'main',
          stable_commit TEXT,
          stable_verified INTEGER NOT NULL DEFAULT 0,
          stable_verified_at TEXT,
          stable_verification_summary TEXT,
          last_active_branch TEXT,
          last_active_commit TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS version_switches (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          from_branch TEXT,
          from_commit TEXT NOT NULL,
          to_branch TEXT,
          to_commit TEXT NOT NULL,
          checkpoint_ref TEXT,
          checkpoint_patch_path TEXT,
          verification_status TEXT NOT NULL,
          verification_summary TEXT NOT NULL,
          outcome TEXT NOT NULL,
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
];

function runMigrations(): { integrity: string; migratedVersions: number[]; backupPath: string | null } {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((r) => r.version)
  );

  const pending = MIGRATIONS.filter((m) => !applied.has(m.version));
  let backupPath: string | null = null;
  const migratedVersions: number[] = [];

  if (pending.length > 0) {
    // Only back up if the DB already has existing user tables/data before migrating!
    const hasExistingTables = tableExists('projects') || tableExists('deployments');
    if (hasExistingTables) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupPath = createSafeSqliteBackup(
        path.join(backupDir, `pre-migration-v${pending[0].version}-${stamp}.sqlite`)
      );
    }

    for (const m of pending) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        m.up();
        // Verify foreign-key consistency inside migration before marking applied
        const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
        if (fkIssues.length > 0) {
          throw new Error(`Foreign key check failed after migration v${m.version}: ${JSON.stringify(fkIssues.slice(0, 3))}`);
        }
        db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
          m.version,
          new Date().toISOString()
        );
        db.exec('COMMIT;');
        migratedVersions.push(m.version);
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    }
  }

  // Startup quick integrity verification
  const qCheck = db.prepare('PRAGMA quick_check').get() as { quick_check?: string };
  const integrity = qCheck?.quick_check ?? 'unknown';
  if (integrity !== 'ok') {
    throw new Error(`SQLite quick_check failed: ${integrity}`);
  }

  if (migratedVersions.length > 0 && tableExists('audit_logs')) {
    db.prepare(
      'INSERT INTO audit_logs (id, timestamp, actor, action, project_id, outcome, details) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(
      crypto.randomUUID(),
      new Date().toISOString(),
      'system',
      'database.migrate',
      null,
      'succeeded',
      `Applied schema migration(s) v${migratedVersions.join(', v')}; backup=${backupPath ?? 'initial-db'}; quick_check=${integrity}`
    );
  }

  return { integrity, migratedVersions, backupPath };
}

parentPort?.on('message', (msg: WorkerMessage) => {
  try {
    switch (msg.op) {
      case 'init': {
        const res = runMigrations();
        parentPort?.postMessage({ id: msg.id, ok: true, result: res });
        break;
      }
      case 'get': {
        const row = db.prepare(msg.sql!).get(...((msg.params ?? []) as never[]));
        parentPort?.postMessage({ id: msg.id, ok: true, result: row ?? null });
        break;
      }
      case 'all': {
        const rows = db.prepare(msg.sql!).all(...((msg.params ?? []) as never[]));
        parentPort?.postMessage({ id: msg.id, ok: true, result: rows });
        break;
      }
      case 'run': {
        const info = db.prepare(msg.sql!).run(...((msg.params ?? []) as never[]));
        parentPort?.postMessage({ id: msg.id, ok: true, result: { changes: Number(info.changes ?? 0) } });
        break;
      }
      case 'transaction': {
        db.exec('BEGIN IMMEDIATE;');
        try {
          for (const step of msg.ops ?? []) {
            db.prepare(step.sql).run(...((step.params ?? []) as never[]));
          }
          db.exec('COMMIT;');
          parentPort?.postMessage({ id: msg.id, ok: true, result: { ok: true } });
        } catch (err) {
          db.exec('ROLLBACK;');
          throw err;
        }
        break;
      }
      case 'backup': {
        const dest = createSafeSqliteBackup(msg.destPath!);
        parentPort?.postMessage({ id: msg.id, ok: true, result: { path: dest } });
        break;
      }
      case 'quickCheck': {
        const row = db.prepare('PRAGMA quick_check').get() as { quick_check?: string };
        parentPort?.postMessage({ id: msg.id, ok: true, result: row?.quick_check ?? 'unknown' });
        break;
      }
      case 'integrityCheck': {
        const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
        parentPort?.postMessage({ id: msg.id, ok: true, result: row?.integrity_check ?? 'unknown' });
        break;
      }
      case 'close': {
        db.close();
        parentPort?.postMessage({ id: msg.id, ok: true, result: true });
        process.exit(0);
      }
    }
  } catch (err) {
    parentPort?.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
