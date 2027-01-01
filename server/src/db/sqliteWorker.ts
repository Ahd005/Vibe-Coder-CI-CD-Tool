import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

interface WorkerMessage {
  id: number;
  op: 'init' | 'get' | 'all' | 'run' | 'transaction' | 'backup' | 'integrityCheck' | 'close';
  sql?: string;
  params?: unknown[];
  ops?: Array<{ sql: string; params?: unknown[] }>;
  destPath?: string;
}

const dbPath: string = workerData.dbPath;
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA synchronous = NORMAL;');

const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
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
    `,
  },
  {
    version: 2,
    sql: `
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
    `,
  },
];

function addColumnIfMissing(table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function runMigrations(): string {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map(
      (r) => r.version
    )
  );

  for (const m of MIGRATIONS) {
    if (!applied.has(m.version)) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(m.sql);
        db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
          m.version,
          new Date().toISOString()
        );
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    }
  }

  // Ensure incremental columns on existing v1 tables
  addColumnIfMissing('issues', 'observed_fact', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('fix_proposals', 'backup_path', 'TEXT');

  const check = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
  return check?.integrity_check ?? 'ok';
}

parentPort?.on('message', (msg: WorkerMessage) => {
  try {
    switch (msg.op) {
      case 'init': {
        const integrity = runMigrations();
        parentPort?.postMessage({ id: msg.id, ok: true, result: { integrity } });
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
        const dest = msg.destPath!;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (fs.existsSync(dest)) fs.unlinkSync(dest);
        db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
        parentPort?.postMessage({ id: msg.id, ok: true, result: { path: dest } });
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
