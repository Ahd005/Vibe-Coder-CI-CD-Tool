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
import type { DockerDbType, DockerSandboxAdapter, ProvisionedDockerContainer } from './dockerSandboxAdapter.js';

export interface IsolatedDatabaseProvision {
  adapter: 'sqlite' | 'postgresql' | 'mysql' | 'mongodb' | 'redis' | 'none' | 'unsupported';
  isolated: boolean;
  isolationVerified: boolean;
  isolatedDbPath: string | null;
  env: Record<string, string>;
  migrationsApplied: string[];
  sessions: DatabaseSessionRecord[];
  containers: ProvisionedDockerContainer[];
  cleanup: () => boolean;
  note: string;
}

const DOCKER_SUPPORTED_ENGINES = new Set<DatabaseEngineType>(['postgresql', 'mysql', 'mongodb', 'redis']);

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
 * Multi-Database DatabaseIsolationManager (Honest Isolation Edition).
 * - Provisions an independent DatabaseSessionRecord for EVERY detected database engine.
 * - SQLite: genuine disposable temporary SQLite file + migrations + transaction read/write verification (`isolation_verified` -> `read_write_tested`).
 * - PostgreSQL/MySQL/MongoDB/Redis with Docker running: provisions real disposable containers via DockerSandboxAdapter (`isolation_verified` -> `provisioned`) with guaranteed container cleanup on stop.
 * - Developer-supplied loopback external DB URL without Docker: classified HONESTLY as `connection_configured` (`isolationVerified: false`), NEVER falsely labelled `isolated_ready` or `isolation_verified`!
 *   Write-enabled preview stays fail-closed unless Docker provisions a disposable container OR the developer explicitly confirms `disposableTestDbConfirmed`.
 */
export class DatabaseIsolationManager {
  constructor(
    private readonly security: SecurityEngine,
    private readonly credentials?: CredentialStore,
    private readonly dockerAdapter?: DockerSandboxAdapter
  ) {}

  public evaluateIsolation(
    project: Project,
    analysis: ProjectAnalysis,
    dockerAvailable: boolean
  ): {
    adapter: IsolatedDatabaseProvision['adapter'];
    isolated: boolean;
    isolationVerified: boolean;
    status: 'isolated_ready' | 'isolation_verified' | 'connection_configured' | 'not_configured' | 'no_database';
    sessions: DatabaseSessionRecord[];
    message: string;
  } {
    const dbs = analysis.databases;
    if (dbs.length === 0) {
      return {
        adapter: 'none',
        isolated: true,
        isolationVerified: true,
        status: 'no_database',
        sessions: [],
        message: 'No database detected; preview runs without a database.',
      };
    }

    const sessions: DatabaseSessionRecord[] = [];
    const dbRefs = project.config?.databaseRefs ?? {};
    const disposableConfirmed = Boolean(project.config?.disposableTestDbConfirmed);

    for (const dbName of dbs) {
      const { engine, envVar } = mapEngineMeta(dbName);
      const id = `dbsess-${engine}`;

      if (engine === 'sqlite') {
        sessions.push({
          id,
          engine: 'sqlite',
          displayName: dbName,
          isolated: true,
          isolationVerified: true,
          provisioningStrategy: 'disposable_sqlite',
          status: 'isolation_verified',
          envVarName: 'DATABASE_URL',
          isolatedDbPath: null,
          disposableContainerId: null,
          hostLabel: 'local-temp-file',
          migrationsApplied: [],
          readWriteVerified: false,
          isolationEvidence: 'Unique disposable preview SQLite file per session (original DB never mounted).',
          message: 'SQLite isolation verified: VibeCI will provision an isolated temporary preview SQLite DB with migrations and verify read/write transactions.',
        });
        continue;
      }

      // Check per-engine credential ref first, then legacy single testDatabaseUrlRef
      const ref =
        dbRefs[engine] ||
        dbRefs[dbName.toLowerCase()] ||
        (dbs.filter((d) => d !== 'SQLite').length === 1 ? project.config?.testDatabaseUrlRef : null);

      if (ref) {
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
            isolationVerified: false,
            provisioningStrategy: 'blocked',
            status: 'blocked',
            envVarName: envVar,
            isolatedDbPath: null,
            disposableContainerId: null,
            hostLabel: null,
            migrationsApplied: [],
            readWriteVerified: false,
            isolationEvidence: 'Credential reference could not be resolved from OS vault.',
            message: `External ${dbName} test credential reference is unreadable or missing from the OS credential store.`,
          });
          continue;
        }

        const check = verifyLocalTestConnectionString(resolvedUrl);
        if (!check.ok) {
          sessions.push({
            id,
            engine,
            displayName: dbName,
            isolated: false,
            isolationVerified: false,
            provisioningStrategy: 'blocked',
            status: 'blocked',
            envVarName: envVar,
            isolatedDbPath: null,
            disposableContainerId: null,
            hostLabel: check.hostLabel,
            migrationsApplied: [],
            readWriteVerified: false,
            isolationEvidence: check.reason,
            message: `Blocked ${dbName}: ${check.reason}`,
          });
          continue;
        }

        // CRITICAL HONESTY RULE:
        // A localhost URL proves only loopback reachability — NOT that the database is disposable or isolated!
        // Never mark an unverified external loopback DB as `isolation_verified` or `isolated_ready`.
        sessions.push({
          id,
          engine,
          displayName: dbName,
          isolated: disposableConfirmed,
          isolationVerified: false,
          provisioningStrategy: 'external_loopback_unverified',
          status: 'connection_configured',
          envVarName: envVar,
          isolatedDbPath: null,
          disposableContainerId: null,
          hostLabel: check.hostLabel,
          migrationsApplied: [],
          readWriteVerified: false,
          isolationEvidence: disposableConfirmed
            ? `Loopback connection configured (${check.hostLabel}) and developer confirmed disposable test DB; NOT container-isolated by VibeCI.`
            : `Loopback connection configured (${check.hostLabel}), but isolation is NOT verified: a localhost URL could still point to your primary dev database. Enable Docker disposable containers or explicitly confirm this is a disposable test DB.`,
          message: disposableConfirmed
            ? `${dbName} connection configured (${check.hostLabel}, developer-confirmed disposable; not container-verified).`
            : `${dbName} connection configured (${check.hostLabel}), but isolation is NOT verified — confirm it is a disposable test DB or enable Docker containers before write-enabled preview.`,
        });
        continue;
      }

      // If Docker is running and supports this engine, VibeCI can genuinely provision a fresh disposable container!
      if (dockerAvailable && DOCKER_SUPPORTED_ENGINES.has(engine)) {
        sessions.push({
          id,
          engine,
          displayName: dbName,
          isolated: true,
          isolationVerified: true,
          provisioningStrategy: 'docker_disposable_container',
          status: 'isolation_verified',
          envVarName: envVar,
          isolatedDbPath: null,
          disposableContainerId: null,
          hostLabel: 'docker-ephemeral-container',
          migrationsApplied: [],
          readWriteVerified: false,
          isolationEvidence: `Docker Engine running: VibeCI will provision a fresh disposable ${dbName} container with ephemeral credentials and destroy it on stop.`,
          message: `${dbName} isolation verified via Docker disposable container.`,
        });
        continue;
      }

      sessions.push({
        id,
        engine,
        displayName: dbName,
        isolated: false,
        isolationVerified: false,
        provisioningStrategy: 'unconfigured',
        status: 'not_configured',
        envVarName: envVar,
        isolatedDbPath: null,
        disposableContainerId: null,
        hostLabel: null,
        migrationsApplied: [],
        readWriteVerified: false,
        isolationEvidence: 'No disposable container or verified local test instance configured.',
        message: dockerAvailable
          ? `DATABASE ISOLATION NOT CONFIGURED for ${dbName}: engine is not supported by built-in disposable containers; configure a dedicated local test ${dbName} instance.`
          : `DATABASE ISOLATION NOT CONFIGURED for ${dbName}: Docker is unavailable. Install Docker for disposable ${dbName} containers or configure a dedicated local test ${dbName} URL — VibeCI refuses to substitute SQLite or touch production.`,
      });
    }

    const unisolated = sessions.filter((s) => !s.isolated);
    const allIsolated = unisolated.length === 0;
    const allIsolationVerified = sessions.every((s) => s.isolationVerified);
    const primaryEngine = sessions.find((s) => s.engine !== 'sqlite')?.engine ?? sessions[0]?.engine ?? 'none';
    const adapterCompat: IsolatedDatabaseProvision['adapter'] =
      primaryEngine === 'mariadb'
        ? 'mysql'
        : primaryEngine === 'mssql'
        ? 'unsupported'
        : (primaryEngine as IsolatedDatabaseProvision['adapter']);

    const aggregateStatus: 'isolation_verified' | 'connection_configured' | 'not_configured' =
      allIsolationVerified
        ? 'isolation_verified'
        : sessions.some((s) => s.status === 'connection_configured')
        ? 'connection_configured'
        : 'not_configured';

    return {
      adapter: adapterCompat,
      isolated: allIsolated,
      isolationVerified: allIsolationVerified,
      status: aggregateStatus,
      sessions,
      message: allIsolationVerified
        ? sessions.length > 1
          ? `All ${sessions.length} database engines have verified disposable isolation (${sessions.map((s) => s.displayName).join(', ')}).`
          : sessions[0].message
        : allIsolated
        ? `All ${sessions.length} database(s) are configured for local preview, but external loopback isolation is developer-confirmed (not container-verified).`
        : unisolated.map((u) => u.message).join(' | '),
    };
  }

  private verifySqliteTransactionProbe(isolatedDbPath: string): boolean {
    const probeScript = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.env.PROBE_DB);
      db.exec('PRAGMA foreign_keys = ON;');
      db.exec('CREATE TABLE IF NOT EXISTS _vibeci_init_probe (id INTEGER PRIMARY KEY, val TEXT);');
      db.exec('BEGIN;');
      db.prepare('INSERT INTO _vibeci_init_probe (val) VALUES (?)').run('ok');
      const row = db.prepare('SELECT val FROM _vibeci_init_probe LIMIT 1').get();
      db.exec('ROLLBACK;');
      db.exec('DROP TABLE IF EXISTS _vibeci_init_probe;');
      db.close();
      process.stdout.write(row && row.val === 'ok' ? 'OK' : 'FAIL');
    `;
    try {
      const out = execFileSync(process.execPath, ['-e', probeScript], {
        env: { ...process.env, PROBE_DB: isolatedDbPath },
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      }).trim();
      return out === 'OK';
    } catch {
      return false;
    }
  }

  private assignEngineEnv(env: Record<string, string>, engine: DatabaseEngineType, envVarName: string, url: string): void {
    env[envVarName] = url;
    if (engine === 'postgresql') env.POSTGRES_URL = url;
    if (engine === 'redis') env.REDIS_URL = url;
    if (engine === 'mongodb') env.MONGODB_URI = url;
    if (engine === 'mysql' || engine === 'mariadb') env.MYSQL_URL = url;
    if (engine === 'mssql') env.MSSQL_URL = url;
  }

  /**
   * Async provisioning that actually launches disposable Docker containers for PostgreSQL,
   * MySQL, MongoDB, and Redis when Docker is running, creates disposable SQLite files with
   * migrations + transaction probe, and enforces fail-closed checks on unverified external DBs.
   */
  public async provisionForSessionAsync(params: {
    sessionId: string;
    project: Project;
    analysis: ProjectAnalysis;
    sessionDir: string;
    workspaceDir: string;
    dockerAvailable: boolean;
  }): Promise<IsolatedDatabaseProvision> {
    const evalRes = this.evaluateIsolation(params.project, params.analysis, params.dockerAvailable);
    if (!evalRes.isolated) {
      throw new Error(evalRes.message);
    }
    if (evalRes.sessions.length === 0) {
      return {
        adapter: 'none',
        isolated: true,
        isolationVerified: true,
        isolatedDbPath: null,
        env: {},
        migrationsApplied: [],
        sessions: [],
        containers: [],
        cleanup: () => true,
        note: evalRes.message,
      };
    }

    const env: Record<string, string> = {};
    let primarySqlitePath: string | null = null;
    const allMigrationsApplied: string[] = [];
    const provisionedSessions: DatabaseSessionRecord[] = [];
    const containers: ProvisionedDockerContainer[] = [];
    const dbRefs = params.project.config?.databaseRefs ?? {};

    try {
      for (const sess of evalRes.sessions) {
        if (sess.engine === 'sqlite') {
          fs.mkdirSync(params.sessionDir, { recursive: true });
          const isolatedDbPath = path.join(params.sessionDir, 'preview.sqlite');
          this.removeSqliteFiles(isolatedDbPath);
          const applied = this.applySqliteMigrations(isolatedDbPath, params.workspaceDir, params.analysis.migrations);
          const rwOk = this.verifySqliteTransactionProbe(isolatedDbPath);
          primarySqlitePath = isolatedDbPath;
          allMigrationsApplied.push(...applied);

          env.SQLITE_DB_PATH = isolatedDbPath;
          env.DB_PATH = isolatedDbPath;
          env.VIBECI_PREVIEW_DB_PATH = isolatedDbPath;
          if (!env.DATABASE_URL) env.DATABASE_URL = `sqlite://${isolatedDbPath}`;

          provisionedSessions.push({
            ...sess,
            status: rwOk ? 'read_write_tested' : 'provisioned',
            isolatedDbPath,
            migrationsApplied: applied,
            readWriteVerified: rwOk,
            isolationVerified: true,
            isolationEvidence: `Disposable preview SQLite provisioned (${applied.length} migration(s), transaction probe=${rwOk ? 'passed' : 'failed'}).`,
          });
        } else if (sess.provisioningStrategy === 'docker_disposable_container' && this.dockerAdapter) {
          const container = await this.dockerAdapter.startIsolatedDatabaseContainer({
            sessionId: params.sessionId,
            dbType: sess.engine as DockerDbType,
          });
          containers.push(container);
          this.assignEngineEnv(env, sess.engine, sess.envVarName, container.connectionUrl);

          provisionedSessions.push({
            ...sess,
            status: 'provisioned',
            isolationVerified: true,
            disposableContainerId: container.containerId,
            hostLabel: `docker://127.0.0.1:${container.hostPort}`,
            readWriteVerified: false,
            isolationEvidence: `Disposable Docker ${sess.displayName} container ${container.containerId.slice(0, 12)} running on 127.0.0.1:${container.hostPort} (auto-destroyed on stop).`,
          });
        } else {
          // Developer-confirmed external loopback DB (NOT container-verified!)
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
            this.assignEngineEnv(env, sess.engine, sess.envVarName, resolvedUrl);
          }
          provisionedSessions.push({
            ...sess,
            status: 'connection_configured',
            isolationVerified: false,
            readWriteVerified: false,
            isolationEvidence: `${sess.isolationEvidence} Injected via ${sess.envVarName} (redacted; NOT container-isolated or auto-dropped by VibeCI).`,
          });
        }
      }
    } catch (err) {
      for (const c of containers) c.stopAndRemove();
      throw err;
    }

    const cleanup = (): boolean => {
      let ok = true;
      for (const c of containers) {
        if (!c.stopAndRemove()) ok = false;
      }
      if (!this.removeSqliteFiles(primarySqlitePath)) ok = false;
      return ok;
    };

    const allVerified = provisionedSessions.every((s) => s.isolationVerified);
    return {
      adapter: evalRes.adapter,
      isolated: true,
      isolationVerified: allVerified,
      isolatedDbPath: primarySqlitePath,
      env,
      migrationsApplied: allMigrationsApplied,
      sessions: provisionedSessions,
      containers,
      cleanup,
      note: allVerified
        ? provisionedSessions.length > 1
          ? `Provisioned ${provisionedSessions.length} disposable isolated database sessions (${provisionedSessions.map((s) => s.displayName).join(', ')}). Original databases untouched.`
          : provisionedSessions[0].engine === 'sqlite' && allMigrationsApplied.length > 0
          ? `Isolated preview SQLite created with ${allMigrationsApplied.length} migration(s) applied (${allMigrationsApplied.join(', ')}). Original database untouched.`
          : evalRes.message
        : `Preview configured against developer-confirmed local external database(s) (${provisionedSessions.map((s) => s.displayName).join(', ')}); container-level isolation is NOT verified.`,
    };
  }

  /**
   * Synchronous helper for SQLite & local config provisioning (preserved for direct tests).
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
        isolationVerified: true,
        isolatedDbPath: null,
        env: {},
        migrationsApplied: [],
        sessions: [],
        containers: [],
        cleanup: () => true,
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
        const rwOk = this.verifySqliteTransactionProbe(isolatedDbPath);
        primarySqlitePath = isolatedDbPath;
        allMigrationsApplied.push(...applied);

        env.SQLITE_DB_PATH = isolatedDbPath;
        env.DB_PATH = isolatedDbPath;
        env.VIBECI_PREVIEW_DB_PATH = isolatedDbPath;
        if (!env.DATABASE_URL) env.DATABASE_URL = `sqlite://${isolatedDbPath}`;

        provisionedSessions.push({
          ...sess,
          status: rwOk ? 'read_write_tested' : 'provisioned',
          isolatedDbPath,
          migrationsApplied: applied,
          readWriteVerified: rwOk,
          isolationVerified: true,
          isolationEvidence: `Disposable preview SQLite provisioned (${applied.length} migration(s), transaction probe=${rwOk ? 'passed' : 'failed'}).`,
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
          this.assignEngineEnv(env, sess.engine, sess.envVarName, resolvedUrl);
        }
        provisionedSessions.push({
          ...sess,
          status: 'connection_configured',
          isolationVerified: false,
          readWriteVerified: false,
          isolationEvidence: `${sess.isolationEvidence} Injected via ${sess.envVarName} (redacted; NOT container-isolated).`,
        });
      }
    }

    const allVerified = provisionedSessions.every((s) => s.isolationVerified);
    return {
      adapter: evalRes.adapter,
      isolated: true,
      isolationVerified: allVerified,
      isolatedDbPath: primarySqlitePath,
      env,
      migrationsApplied: allMigrationsApplied,
      sessions: provisionedSessions,
      containers: [],
      cleanup: () => this.removeSqliteFiles(primarySqlitePath),
      note: allVerified
        ? evalRes.message
        : `Preview configured against developer-confirmed external loopback database(s); container-level isolation is NOT verified.`,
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
