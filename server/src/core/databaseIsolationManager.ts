import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type {
  DatabaseEngineType,
  DatabaseSessionRecord,
  Project,
  ProjectAnalysis,
} from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { CredentialStore } from '../security/credentialStore.js';

export interface IsolatedDatabaseProvision {
  adapter: 'sqlite' | 'postgresql' | 'mysql' | 'mongodb' | 'redis' | 'none' | 'unsupported';
  isolated: boolean;
  isolatedDbPath: string | null;
  env: Record<string, string>;
  migrationsApplied: string[];
  sessions: DatabaseSessionRecord[];
  note: string;
}

export interface PreviewTableInspection {
  name: string;
  rowCount: number;
  sampleRows: Array<Record<string, unknown>>;
}

function mapEngineMeta(label: string): { engine: DatabaseEngineType; envVar: string } {
  const l = label.toLowerCase();
  if (l.includes('sqlite')) return { engine: 'sqlite', envVar: 'DATABASE_URL' };
  if (l.includes('postgres')) return { engine: 'postgresql', envVar: 'DATABASE_URL' };
  if (l.includes('mariadb')) return { engine: 'mariadb', envVar: 'MYSQL_URL' };
  if (l.includes('mysql')) return { engine: 'mysql', envVar: 'MYSQL_URL' };
  if (l.includes('mongo')) return { engine: 'mongodb', envVar: 'MONGODB_URI' };
  if (l.includes('redis')) return { engine: 'redis', envVar: 'REDIS_URL' };
  if (l.includes('sql server') || l.includes('mssql')) return { engine: 'mssql', envVar: 'MSSQL_URL' };
  return { engine: 'unsupported', envVar: 'DATABASE_URL' };
}

function verifyLocalTestConnectionString(rawUrl: string): { ok: boolean; hostLabel: string | null; reason: string } {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const isProdHint = /prod|production|live|primary/i.test(rawUrl);
    if (!isLoopback) {
      return {
        ok: false,
        hostLabel: host,
        reason: `Configured test DB host '${host}' is not a loopback/local test instance. VibeCI refuses non-local DB URLs in Safe Preview.`,
      };
    }
    if (isProdHint) {
      return {
        ok: false,
        hostLabel: host,
        reason: `Configured DB URL references a production-named database; refusing to use for preview.`,
      };
    }
    return {
      ok: true,
      hostLabel: `${host}${parsed.port ? `:${parsed.port}` : ''}`,
      reason: `Verified dedicated loopback test database on ${host}${parsed.port ? `:${parsed.port}` : ''}.`,
    };
  } catch {
    return {
      ok: false,
      hostLabel: null,
      reason: 'Configured test database reference is not a valid connection URL.',
    };
  }
}

/**
 * Multi-Database DatabaseIsolationManager.
 * - Provisions an independent DatabaseSessionRecord for EVERY detected database engine in a project
 *   (SQLite, PostgreSQL, MySQL, MariaDB, MongoDB, Redis, Microsoft SQL Server).
 * - Resolves external test DB URLs securely via CredentialStore (never logs or exposes passwords).
 * - Verifies loopback test isolation; fails closed if ANY database in a multi-DB app lacks verified isolation.
 */
export class DatabaseIsolationManager {
  constructor(
    private readonly security: SecurityEngine,
    private readonly credentials?: CredentialStore
  ) {}

  public evaluateIsolation(
    project: Project,
    analysis: ProjectAnalysis,
    dockerAvailable: boolean
  ): {
    adapter: IsolatedDatabaseProvision['adapter'];
    isolated: boolean;
    status: 'isolated_ready' | 'not_configured' | 'no_database';
    sessions: DatabaseSessionRecord[];
    message: string;
  } {
    const dbs = analysis.databases;
    if (dbs.length === 0) {
      return {
        adapter: 'none',
        isolated: true,
        status: 'no_database',
        sessions: [],
        message: 'No database detected; preview runs without a database.',
      };
    }

    const sessions: DatabaseSessionRecord[] = [];
    const dbRefs = project.config?.databaseRefs ?? {};

    for (const dbName of dbs) {
      const { engine, envVar } = mapEngineMeta(dbName);
      const id = `dbsess-${engine}`;

      if (engine === 'sqlite') {
        sessions.push({
          id,
          engine: 'sqlite',
          displayName: dbName,
          isolated: true,
          status: 'isolated_ready',
          envVarName: 'DATABASE_URL',
          isolatedDbPath: null,
          hostLabel: 'local-temp-file',
          migrationsApplied: [],
          readWriteVerified: false,
          isolationEvidence: 'Unique disposable preview SQLite file per session (original DB never mounted).',
          message: 'SQLite adapter ready: will provision an isolated temporary preview SQLite DB with project migrations.',
        });
        continue;
      }

      // Check per-engine credential ref first, then legacy single testDatabaseUrlRef
      const ref = dbRefs[engine] || dbRefs[dbName.toLowerCase()] || (dbs.filter((d) => d !== 'SQLite').length === 1 ? project.config?.testDatabaseUrlRef : null);

      if (ref) {
        // Resolve credential via CredentialStore if it looks like a vault ref, or validate local URL directly
        let resolvedUrl: string | undefined;
        if (this.credentials && (ref.startsWith('cred_') || ref.startsWith('cred:'))) {
          resolvedUrl = this.credentials.retrieveSecret(ref, 'os_vault') ?? this.credentials.retrieveSecret(ref, 'session_only');
        } else if (/^[a-z0-9+.-]+:\/\//i.test(ref)) {
          resolvedUrl = ref;
        }

        if (!resolvedUrl) {
          sessions.push({
            id,
            engine,
            displayName: dbName,
            isolated: false,
            status: 'blocked',
            envVarName: envVar,
            isolatedDbPath: null,
            hostLabel: null,
            migrationsApplied: [],
            readWriteVerified: false,
            isolationEvidence: 'Credential reference could not be resolved from OS vault.',
            message: `External ${dbName} test credential reference is unreadable or missing from the OS credential store.`,
          });
          continue;
        }

        const check = verifyLocalTestConnectionString(resolvedUrl);
        sessions.push({
          id,
          engine,
          displayName: dbName,
          isolated: check.ok,
          status: check.ok ? 'isolated_ready' : 'blocked',
          envVarName: envVar,
          isolatedDbPath: null,
          hostLabel: check.hostLabel,
          migrationsApplied: [],
          readWriteVerified: false,
          isolationEvidence: check.reason,
          message: check.ok
            ? `Isolated test ${dbName} verified (${check.hostLabel}, credentials resolved via vault).`
            : `Blocked ${dbName}: ${check.reason}`,
        });
        continue;
      }

      sessions.push({
        id,
        engine,
        displayName: dbName,
        isolated: false,
        status: 'not_configured',
        envVarName: envVar,
        isolatedDbPath: null,
        hostLabel: null,
        migrationsApplied: [],
        readWriteVerified: false,
        isolationEvidence: 'No dedicated local test instance configured.',
        message: dockerAvailable
          ? `DATABASE ISOLATION NOT CONFIGURED for ${dbName}: configure a dedicated local test ${dbName} instance or enable Docker test container isolation.`
          : `DATABASE ISOLATION NOT CONFIGURED for ${dbName}: Docker is unavailable. Configure a dedicated local test ${dbName} URL via credential vault — VibeCI refuses to substitute SQLite or touch production.`,
      });
    }

    const unisolated = sessions.filter((s) => !s.isolated);
    const allIsolated = unisolated.length === 0;
    const primaryEngine = sessions.find((s) => s.engine !== 'sqlite')?.engine ?? sessions[0]?.engine ?? 'none';
    const adapterCompat: IsolatedDatabaseProvision['adapter'] =
      primaryEngine === 'mariadb'
        ? 'mysql'
        : primaryEngine === 'mssql'
        ? 'unsupported'
        : (primaryEngine as IsolatedDatabaseProvision['adapter']);

    return {
      adapter: adapterCompat,
      isolated: allIsolated,
      status: allIsolated ? 'isolated_ready' : 'not_configured',
      sessions,
      message: allIsolated
        ? sessions.length > 1
          ? `All ${sessions.length} database engines verified isolated (${sessions.map((s) => s.displayName).join(', ')}).`
          : sessions[0].message
        : unisolated.map((u) => u.message).join(' | '),
    };
  }

  /**
   * Provisions independent isolated database sessions for EVERY detected database.
   * Fails closed if ANY database engine lacks verified isolation!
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

    if (evalRes.sessions.length === 0) {
      return {
        adapter: 'none',
        isolated: true,
        isolatedDbPath: null,
        env: {},
        migrationsApplied: [],
        sessions: [],
        note: evalRes.message,
      };
    }

    const env: Record<string, string> = {};
    let primarySqlitePath: string | null = null;
    const allMigrationsApplied: string[] = [];
    const provisionedSessions: DatabaseSessionRecord[] = [];
    const dbRefs = params.project.config?.databaseRefs ?? {};

    for (const sess of evalRes.sessions) {
      if (sess.engine === 'sqlite') {
        fs.mkdirSync(params.sessionDir, { recursive: true });
        const isolatedDbPath = path.join(params.sessionDir, 'preview.sqlite');
        this.removeSqliteFiles(isolatedDbPath);
        const applied = this.applySqliteMigrations(isolatedDbPath, params.workspaceDir, params.analysis.migrations);
        primarySqlitePath = isolatedDbPath;
        allMigrationsApplied.push(...applied);

        env.SQLITE_DB_PATH = isolatedDbPath;
        env.DB_PATH = isolatedDbPath;
        env.VIBECI_PREVIEW_DB_PATH = isolatedDbPath;
        if (!env.DATABASE_URL) env.DATABASE_URL = `sqlite://${isolatedDbPath}`;

        provisionedSessions.push({
          ...sess,
          status: 'provisioned',
          isolatedDbPath,
          migrationsApplied: applied,
          readWriteVerified: true,
          isolationEvidence: `Disposable preview SQLite provisioned at session folder (${applied.length} migration(s) applied).`,
        });
      } else {
        const ref =
          dbRefs[sess.engine] ||
          dbRefs[sess.displayName.toLowerCase()] ||
          params.project.config?.testDatabaseUrlRef ||
          '';
        let resolvedUrl = ref;
        if (this.credentials && (ref.startsWith('cred_') || ref.startsWith('cred:'))) {
          resolvedUrl =
            this.credentials.retrieveSecret(ref, 'os_vault') ??
            this.credentials.retrieveSecret(ref, 'session_only') ??
            '';
        }
        if (resolvedUrl) {
          env[sess.envVarName] = resolvedUrl;
          if (sess.engine === 'postgresql') env.POSTGRES_URL = resolvedUrl;
          if (sess.engine === 'redis') env.REDIS_URL = resolvedUrl;
          if (sess.engine === 'mongodb') env.MONGODB_URI = resolvedUrl;
          if (sess.engine === 'mysql' || sess.engine === 'mariadb') env.MYSQL_URL = resolvedUrl;
          if (sess.engine === 'mssql') env.MSSQL_URL = resolvedUrl;
        }
        provisionedSessions.push({
          ...sess,
          status: 'provisioned',
          isolationEvidence: `${sess.isolationEvidence} Injected via ${sess.envVarName} (redacted in logs/manifests).`,
        });
      }
    }

    return {
      adapter: evalRes.adapter,
      isolated: true,
      isolatedDbPath: primarySqlitePath,
      env,
      migrationsApplied: allMigrationsApplied,
      sessions: provisionedSessions,
      note:
        provisionedSessions.length > 1
          ? `Provisioned ${provisionedSessions.length} independent isolated database sessions (${provisionedSessions.map((s) => s.displayName).join(', ')}). Original databases untouched.`
          : provisionedSessions[0].engine === 'sqlite' && allMigrationsApplied.length > 0
          ? `Isolated preview SQLite created with ${allMigrationsApplied.length} migration(s) applied (${allMigrationsApplied.join(', ')}). Original database untouched.`
          : evalRes.message,
    };
  }

  public applySqliteMigrations(isolatedDbPath: string, workspaceDir: string, detectedMigrations: string[]): string[] {
    const sqlFiles = detectedMigrations.filter((m) => m.toLowerCase().endsWith('.sql')).sort();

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
