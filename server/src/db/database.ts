import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function getDefaultDataDir(): string {
  return process.env.VIBECI_DATA_DIR
    ? path.resolve(process.env.VIBECI_DATA_DIR)
    : path.join(os.homedir(), '.vibeci');
}

export class VibeDatabase {
  public readonly db: DatabaseSync;
  public readonly dataDir: string;
  public readonly dbPath: string;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ? path.resolve(dataDir) : getDefaultDataDir();
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'previews'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'repos'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'reports'), { recursive: true });

    this.dbPath = path.join(this.dataDir, 'vibeci.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    this.recoverCrashedOperations();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = new Set<number>(
      (this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map(
        (r) => r.version
      )
    );

    const migrations: Array<{ version: number; sql: string }> = [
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

          CREATE TABLE IF NOT EXISTS deployments (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            version TEXT NOT NULL,
            git_branch TEXT,
            git_commit TEXT,
            deployed_at TEXT NOT NULL,
            artifact_path TEXT NOT NULL,
            artifact_checksum TEXT NOT NULL,
            target TEXT NOT NULL,
            port INTEGER,
            deploy_url TEXT,
            status TEXT NOT NULL,
            previous_successful_deployment_id TEXT,
            pipeline_run_id TEXT,
            security_summary TEXT NOT NULL DEFAULT '',
            logs TEXT NOT NULL DEFAULT '',
            config_fingerprint TEXT NOT NULL DEFAULT '',
            migration_version TEXT NOT NULL DEFAULT 'none',
            rollback_available INTEGER NOT NULL DEFAULT 0,
            is_current INTEGER NOT NULL DEFAULT 0,
            health_status TEXT NOT NULL DEFAULT 'unknown',
            manifest_json TEXT NOT NULL DEFAULT '{}'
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
    ];

    for (const m of migrations) {
      if (!applied.has(m.version)) {
        this.db.exec('BEGIN;');
        try {
          this.db.exec(m.sql);
          this.db
            .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
            .run(m.version, new Date().toISOString());
          this.db.exec('COMMIT;');
        } catch (err) {
          this.db.exec('ROLLBACK;');
          throw err;
        }
      }
    }
  }

  private recoverCrashedOperations(): void {
    const now = new Date().toISOString();
    const crashedRuns = this.db
      .prepare("SELECT id, project_id FROM pipeline_runs WHERE status IN ('running', 'queued')")
      .all() as Array<{ id: string; project_id: string }>;

    for (const run of crashedRuns) {
      this.db
        .prepare("UPDATE pipeline_runs SET status = 'interrupted', ended_at = ?, summary = 'Interrupted by unexpected shutdown; recovered on restart.' WHERE id = ?")
        .run(now, run.id);
      this.db
        .prepare("UPDATE pipeline_stages SET status = 'cancelled', ended_at = ? WHERE run_id = ? AND status IN ('running', 'pending')")
        .run(now, run.id);
      this.insertAudit('system', 'crash_recovery.pipeline', run.project_id, 'succeeded', `Recovered interrupted pipeline run ${run.id}`);
    }

    const crashedDeploys = this.db
      .prepare("SELECT id, project_id FROM deployments WHERE status = 'deploying'")
      .all() as Array<{ id: string; project_id: string }>;

    for (const dep of crashedDeploys) {
      this.db
        .prepare("UPDATE deployments SET status = 'interrupted', health_status = 'stopped', logs = logs || '\n[RECOVERY] Interrupted by unexpected shutdown.' WHERE id = ?")
        .run(dep.id);
      this.insertAudit('system', 'crash_recovery.deployment', dep.project_id, 'succeeded', `Recovered interrupted deployment ${dep.id}`);
    }
  }

  public insertAudit(
    actor: 'user' | 'system' | 'mcp' | 'ai',
    action: string,
    projectId: string | null,
    outcome: 'allowed' | 'denied' | 'succeeded' | 'failed',
    details: string
  ): void {
    const id = crypto.randomUUID();
    this.db
      .prepare(
        'INSERT INTO audit_logs (id, timestamp, actor, action, project_id, outcome, details) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, new Date().toISOString(), actor, action, projectId, outcome, details);
  }

  public close(): void {
    this.db.close();
  }
}
