import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Project, ProjectAnalysis } from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';

export interface IsolatedDatabaseProvision {
  adapter: 'sqlite' | 'postgresql' | 'mysql' | 'mongodb' | 'redis' | 'none' | 'unsupported';
  isolated: boolean;
  isolatedDbPath: string | null;
  env: Record<string, string>;
  migrationsApplied: string[];
  note: string;
}

export interface PreviewTableInspection {
  name: string;
  rowCount: number;
  sampleRows: Array<Record<string, unknown>>;
}

/**
 * DatabaseIsolationManager — enforces strict per-database preview isolation.
 * - SQLite: creates a unique temporary preview SQLite file, runs project SQL migrations,
 *   supports Reset Test Data and read-only Preview Data Inspector queries in an isolated helper process.
 * - PostgreSQL / MySQL / MongoDB / Redis: fail-closed unless an explicit dedicated test DB
 *   URL (or Docker test container) is configured. NEVER falls back to production DB.
 */
export class DatabaseIsolationManager {
  constructor(private readonly security: SecurityEngine) {}

  public evaluateIsolation(
    project: Project,
    analysis: ProjectAnalysis,
    dockerAvailable: boolean
  ): {
    adapter: IsolatedDatabaseProvision['adapter'];
    isolated: boolean;
    status: 'isolated_ready' | 'not_configured' | 'no_database';
    message: string;
  } {
    const dbs = analysis.databases;
    if (dbs.length === 0) {
      return {
        adapter: 'none',
        isolated: true,
        status: 'no_database',
        message: 'No database detected; preview runs without a database.',
      };
    }

    const externalDbs = dbs.filter((d) => d !== 'SQLite');
    if (externalDbs.length > 0) {
      const primary = externalDbs[0].toLowerCase();
      const adapterMap: Record<string, IsolatedDatabaseProvision['adapter']> = {
        postgresql: 'postgresql',
        mysql: 'mysql',
        mongodb: 'mongodb',
        redis: 'redis',
      };
      const adapter = adapterMap[primary] ?? 'unsupported';

      // Only allow external DB preview if developer explicitly configured an isolated test DB ref
      if (project.config?.testDatabaseUrlRef) {
        return {
          adapter,
          isolated: true,
          status: 'isolated_ready',
          message: `Explicit isolated test ${externalDbs.join(', ')} configured via project settings.`,
        };
      }

      return {
        adapter,
        isolated: false,
        status: 'not_configured',
        message: dockerAvailable
          ? `DATABASE ISOLATION NOT CONFIGURED: ${externalDbs.join(', ')} detected. Configure a dedicated test database or enable Docker test container isolation before launching write-enabled preview.`
          : `DATABASE ISOLATION NOT CONFIGURED: ${externalDbs.join(', ')} detected and Docker is unavailable. Configure a dedicated test ${externalDbs.join(', ')} instance explicitly — VibeCI refuses to fall back to the original database.`,
      };
    }

    return {
      adapter: 'sqlite',
      isolated: true,
      status: 'isolated_ready',
      message: 'SQLite adapter ready: will provision an isolated temporary preview SQLite DB with project migrations.',
    };
  }

  /**
   * Provisions an isolated preview database for the session.
   * Fails closed if isolation cannot be guaranteed!
   */
  public provisionForSession(params: {
    project: Project;
    analysis: ProjectAnalysis;
    sessionDir: string;
    workspaceDir: string;
    dockerAvailable: boolean;
  }): IsolatedDatabaseProvision {
    const evalRes = this.evaluateIsolation(params.project, params.analysis, params.dockerAvailable);

    if (!evalRes.isolated) {
      throw new Error(evalRes.message);
    }

    if (evalRes.adapter === 'none') {
      return {
        adapter: 'none',
        isolated: true,
        isolatedDbPath: null,
        env: {},
        migrationsApplied: [],
        note: evalRes.message,
      };
    }

    if (evalRes.adapter === 'sqlite') {
      fs.mkdirSync(params.sessionDir, { recursive: true });
      const isolatedDbPath = path.join(params.sessionDir, 'preview.sqlite');
      this.removeSqliteFiles(isolatedDbPath);

      const migrationsApplied = this.applySqliteMigrations(isolatedDbPath, params.workspaceDir, params.analysis.migrations);

      return {
        adapter: 'sqlite',
        isolated: true,
        isolatedDbPath,
        env: {
          DATABASE_URL: `sqlite://${isolatedDbPath}`,
          SQLITE_DB_PATH: isolatedDbPath,
          DB_PATH: isolatedDbPath,
          VIBECI_PREVIEW_DB_PATH: isolatedDbPath,
        },
        migrationsApplied,
        note:
          migrationsApplied.length > 0
            ? `Isolated preview SQLite created with ${migrationsApplied.length} migration(s) applied (${migrationsApplied.join(', ')}). Original database untouched.`
            : 'Isolated temporary preview SQLite provisioned. Original database untouched.',
      };
    }

    // Explicitly configured external test DB ref
    return {
      adapter: evalRes.adapter,
      isolated: true,
      isolatedDbPath: null,
      env: {},
      migrationsApplied: [],
      note: evalRes.message,
    };
  }

  /**
   * Applies `.sql` migrations inside a short isolated Node subprocess using `node:sqlite`
   * so VibeCI's main HTTP/SSE event loop is never blocked and no original DB is touched.
   */
  public applySqliteMigrations(isolatedDbPath: string, workspaceDir: string, detectedMigrations: string[]): string[] {
    const sqlFiles = detectedMigrations
      .filter((m) => m.toLowerCase().endsWith('.sql'))
      .sort();

    // Ensure the isolated SQLite file exists even if app creates tables on startup
    const script = `
      const fs = require('node:fs');
      const { DatabaseSync } = require('node:sqlite');
      const dbPath = process.env.PREVIEW_DB_FILE;
      const files = JSON.parse(process.env.PREVIEW_MIGRATIONS || '[]');
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      const applied = [];
      for (const f of files) {
        const sql = fs.readFileSync(f.abs, 'utf8');
        if (sql.trim()) {
          db.exec(sql);
          applied.push(f.rel);
        }
      }
      db.close();
      process.stdout.write(JSON.stringify(applied));
    `;

    const resolvedFiles = sqlFiles
      .map((rel) => ({ rel, abs: path.join(workspaceDir, rel) }))
      .filter((f) => fs.existsSync(f.abs));

    const out = execFileSync(process.execPath, ['-e', script], {
      env: {
        ...process.env,
        PREVIEW_DB_FILE: isolatedDbPath,
        PREVIEW_MIGRATIONS: JSON.stringify(resolvedFiles),
      },
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });

    try {
      return JSON.parse(out.trim()) as string[];
    } catch {
      return [];
    }
  }

  /**
   * Read-only paginated & searchable inspection of the isolated preview SQLite database.
   * Masks sensitive values (passwords/tokens/secrets/card data) and NEVER allows arbitrary SQL.
   */
  public inspectSqlitePreviewData(
    isolatedDbPath: string | null | undefined,
    opts?: { page?: number; pageSize?: number; search?: string }
  ): PreviewTableInspection[] {
    if (!isolatedDbPath || !fs.existsSync(isolatedDbPath)) return [];
    const page = Math.max(1, Number(opts?.page || 1));
    const pageSize = Math.min(50, Math.max(1, Number(opts?.pageSize || 10)));
    const offset = (page - 1) * pageSize;
    const search = (opts?.search || '').trim().toLowerCase();

    const script = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.env.PREVIEW_DB_FILE, { open: true });
      const limit = Number(process.env.PREVIEW_LIMIT || 10);
      const offset = Number(process.env.PREVIEW_OFFSET || 0);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
      const out = [];
      for (const t of tables) {
        const safeName = String(t.name).replace(/"/g, '""');
        const c = db.prepare('SELECT COUNT(*) as cnt FROM "' + safeName + '"').get();
        const rows = db.prepare('SELECT * FROM "' + safeName + '" LIMIT ? OFFSET ?').all(limit, offset);
        out.push({ name: t.name, rowCount: Number(c.cnt || 0), sampleRows: rows });
      }
      db.close();
      process.stdout.write(JSON.stringify(out));
    `;

    try {
      const raw = execFileSync(process.execPath, ['-e', script], {
        env: {
          ...process.env,
          PREVIEW_DB_FILE: isolatedDbPath,
          PREVIEW_LIMIT: String(search ? 100 : pageSize),
          PREVIEW_OFFSET: String(search ? 0 : offset),
        },
        encoding: 'utf8',
        timeout: 6000,
        windowsHide: true,
      });
      const parsed = JSON.parse(raw.trim()) as PreviewTableInspection[];
      return parsed.map((t) => {
        const redacted = t.sampleRows.map((row) => {
          const clean: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row)) {
            if (/password|secret|token|hash|card|cvv|ssn/i.test(k)) {
              clean[k] = '[REDACTED]';
            } else if (typeof v === 'string') {
              clean[k] = this.security.maskSecrets(v);
            } else {
              clean[k] = v;
            }
          }
          return clean;
        });
        const filtered = search
          ? redacted.filter((r) => JSON.stringify(r).toLowerCase().includes(search)).slice(offset, offset + pageSize)
          : redacted;
        return { name: t.name, rowCount: t.rowCount, sampleRows: filtered };
      });
    } catch {
      return [];
    }
  }

  public removeSqliteFiles(isolatedDbPath: string | null | undefined): boolean {
    if (!isolatedDbPath) return true;
    let ok = true;
    for (const suffix of ['', '-wal', '-shm']) {
      const f = isolatedDbPath + suffix;
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch {
          ok = false;
        }
      }
    }
    return ok && !fs.existsSync(isolatedDbPath);
  }
}
