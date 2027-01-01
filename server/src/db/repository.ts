import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

export function getDefaultDataDir(): string {
  return process.env.VIBECI_DATA_DIR
    ? path.resolve(process.env.VIBECI_DATA_DIR)
    : path.join(os.homedir(), '.vibeci');
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * Isolated async database repository adapter.
 * Runs all synchronous `node:sqlite` operations inside a dedicated Worker Thread
 * so the HTTP/SSE event loop is never blocked and no other module depends on `node:sqlite`.
 */
export class VibeRepository {
  public readonly dataDir: string;
  public readonly dbPath: string;
  private worker: Worker;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private closed = false;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ? path.resolve(dataDir) : getDefaultDataDir();
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'previews'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'repos'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'reports'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'backups'), { recursive: true });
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
      workerData: { dbPath: this.dbPath },
    });

    this.worker.on('message', (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || 'SQLite worker error'));
    });

    this.worker.on('error', (err) => {
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    });
  }

  private call<T>(payload: Record<string, unknown>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Database repository is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, ...payload });
    });
  }

  public async init(): Promise<{ integrity: string }> {
    return await this.call<{ integrity: string }>({ op: 'init' });
  }

  public async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    return await this.call<T | null>({ op: 'get', sql, params });
  }

  public async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return await this.call<T[]>({ op: 'all', sql, params });
  }

  public async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    return await this.call<{ changes: number }>({ op: 'run', sql, params });
  }

  public async transaction(ops: Array<{ sql: string; params?: unknown[] }>): Promise<void> {
    await this.call({ op: 'transaction', ops });
  }

  public async backup(label = 'manual'): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const destPath = path.join(this.dataDir, 'backups', `vibeci-${label}-${stamp}.sqlite`);
    const res = await this.call<{ path: string }>({ op: 'backup', destPath });
    return res.path;
  }

  public async integrityCheck(): Promise<string> {
    return await this.call<string>({ op: 'integrityCheck' });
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
  }): Promise<void> {
    await this.run(
      'INSERT INTO permission_records (id, project_id, action, actor, approved, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        crypto.randomUUID(),
        params.projectId,
        params.action,
        params.actor,
        params.approved ? 1 : 0,
        params.details,
        new Date().toISOString(),
      ]
    );
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.call({ op: 'close' });
    } catch {
      // worker exited
    }
    this.closed = true;
    await this.worker.terminate().catch(() => {});
  }
}
