import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { ExecutionMode } from '../types.js';

export function getDefaultDataDir(): string {
  if (process.env.VIBECI_DATA_DIR) {
    return path.resolve(process.env.VIBECI_DATA_DIR);
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  // When installed as a CLI package inside node_modules, keep user data in ~/.vibeci
  // so it never pollutes the developer's project source or gets wiped on npm install.
  if (__dirname.toLowerCase().includes(`${path.sep}node_modules${path.sep}`)) {
    return path.join(os.homedir(), '.vibeci');
  }
  // When running directly from the VibeCI repository, keep data self-contained in <repo>/.vibeci
  return path.resolve(__dirname, '..', '..', '..', '.vibeci');
}

interface QueuedRequest {
  id: number;
  payload: Record<string, unknown>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export class DatabaseError extends Error {
  public readonly operation: string;
  constructor(operation: string, message: string) {
    super(`[DatabaseError:${operation}] ${message}`);
    this.name = 'DatabaseError';
    this.operation = operation;
  }
}

/**
 * Replaceable async database repository adapter.
 * Owns a single dedicated Worker Thread that holds the `node:sqlite` DatabaseSync connection,
 * and serializes all database operations through a strict FIFO request queue.
 * No other module in VibeCI imports `node:sqlite`.
 */
export class VibeRepository {
  public readonly dataDir: string;
  public readonly dbPath: string;
  public readonly backupDir: string;
  public migrationBackupPath: string | null = null;
  public migratedVersions: number[] = [];

  private worker: Worker;
  private nextId = 1;
  private readonly queue: QueuedRequest[] = [];
  private inFlight: QueuedRequest | null = null;
  private closed = false;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ? path.resolve(dataDir) : getDefaultDataDir();
    this.backupDir = path.join(this.dataDir, 'backups');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'previews'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'repos'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'reports'), { recursive: true });
    fs.mkdirSync(this.backupDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'patch-backups'), { recursive: true });

    this.dbPath = path.join(this.dataDir, 'vibeci.sqlite');

    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const compiledBeside = path.join(__dirname, 'sqliteWorker.js');
    const compiledFromSrc = path.resolve(__dirname, '..', '..', 'dist', 'db', 'sqliteWorker.js');
    const workerScript = fs.existsSync(compiledBeside) ? compiledBeside : compiledFromSrc;

    if (!fs.existsSync(workerScript)) {
      throw new Error(
        `SQLite worker script not found at ${workerScript}. Run 'npm run build:server' before starting VibeCI.`
      );
    }

    this.worker = new Worker(workerScript, {
      workerData: { dbPath: this.dbPath, backupDir: this.backupDir },
    });

    this.worker.on('message', (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const active = this.inFlight;
      if (!active || active.id !== msg.id) return;
      this.inFlight = null;
      if (msg.ok) active.resolve(msg.result);
      else active.reject(new DatabaseError(String(active.payload.op), msg.error || 'Worker failure'));
      this.pumpQueue();
    });

    this.worker.on('error', (err) => {
      const dbErr = new DatabaseError('worker', err.message);
      if (this.inFlight) {
        this.inFlight.reject(dbErr);
        this.inFlight = null;
      }
      while (this.queue.length > 0) {
        this.queue.shift()!.reject(dbErr);
      }
    });
  }

  private pumpQueue(): void {
    if (this.inFlight || this.queue.length === 0) return;
    const next = this.queue.shift()!;
    this.inFlight = next;
    this.worker.postMessage({ id: next.id, ...next.payload });
  }

  private enqueue<T>(payload: Record<string, unknown>): Promise<T> {
    if (this.closed) return Promise.reject(new DatabaseError(String(payload.op), 'Repository is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ id, payload, resolve: resolve as (v: unknown) => void, reject });
      this.pumpQueue();
    });
  }

  public async init(): Promise<{ integrity: string; migratedVersions: number[]; backupPath: string | null }> {
    const res = await this.enqueue<{ integrity: string; migratedVersions: number[]; backupPath: string | null }>({
      op: 'init',
    });
    this.migratedVersions = res.migratedVersions;
    this.migrationBackupPath = res.backupPath;
    return res;
  }

  public async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    return await this.enqueue<T | null>({ op: 'get', sql, params });
  }

  public async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return await this.enqueue<T[]>({ op: 'all', sql, params });
  }

  public async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    return await this.enqueue<{ changes: number }>({ op: 'run', sql, params });
  }

  public async transaction(ops: Array<{ sql: string; params?: unknown[] }>): Promise<void> {
    await this.enqueue({ op: 'transaction', ops });
  }

  public async backup(label = 'manual'): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const destPath = path.join(this.backupDir, `vibeci-${label}-${stamp}.sqlite`);
    const res = await this.enqueue<{ path: string }>({ op: 'backup', destPath });
    return res.path;
  }

  public async quickCheck(): Promise<string> {
    return await this.enqueue<string>({ op: 'quickCheck' });
  }

  public async integrityCheck(): Promise<string> {
    return await this.enqueue<string>({ op: 'integrityCheck' });
  }

  public async insertAudit(
    actor: 'user' | 'system' | 'mcp' | 'ai',
    action: string,
    projectId: string | null,
    outcome: 'allowed' | 'denied' | 'succeeded' | 'failed',
    details: string
  ): Promise<void> {
    await this.run(
      'INSERT INTO audit_logs (id, timestamp, actor, action, project_id, outcome, details) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [crypto.randomUUID(), new Date().toISOString(), actor, action, projectId, outcome, details]
    );
  }

  public async recordPermission(params: {
    projectId: string | null;
    action: string;
    actor: 'user' | 'system' | 'mcp' | 'ai';
    approved: boolean;
    details: string;
    executionMode?: ExecutionMode;
    executable?: string | null;
    arguments?: string | null;
    workingDir?: string | null;
    scope?: 'once' | 'session';
    expiresAt?: string | null;
  }): Promise<string> {
    const id = crypto.randomUUID();
    await this.run(
      `INSERT INTO permission_records (id, project_id, action, actor, approved, details, created_at,
        execution_mode, executable, arguments, working_dir, operation_type, scope, expires_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        params.projectId,
        params.action,
        params.actor,
        params.approved ? 1 : 0,
        params.details,
        new Date().toISOString(),
        params.executionMode ?? 'trusted_local',
        params.executable ?? null,
        params.arguments ?? null,
        params.workingDir ?? null,
        params.action,
        params.scope ?? 'once',
        params.expiresAt ?? null,
        params.approved ? 'approved' : 'denied',
      ]
    );
    return id;
  }

  public async appendDeploymentJournal(attemptId: string, projectId: string, state: string, message: string): Promise<void> {
    await this.run(
      'INSERT INTO deployment_journal (id, attempt_id, project_id, state, message, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
      [crypto.randomUUID(), attemptId, projectId, state, message, new Date().toISOString()]
    );
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.enqueue({ op: 'close' });
    } catch {
      // worker exited
    }
    this.closed = true;
    await this.worker.terminate().catch(() => {});
  }
}
