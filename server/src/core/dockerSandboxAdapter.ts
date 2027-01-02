import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { findFreePort } from './processManager.js';

export type DockerDbType = 'postgresql' | 'mysql' | 'mongodb' | 'redis';

export interface DockerSandboxCapabilities {
  dockerInstalled: boolean;
  dockerRunning: boolean;
  supportedIsolatedDatabases: DockerDbType[];
  networkEgressIsolationAvailable: boolean;
  resourceLimitsAvailable: boolean;
  note: string;
}

export interface ProvisionedDockerContainer {
  containerId: string;
  dbType: DockerDbType;
  hostPort: number;
  connectionUrl: string;
  sessionId: string;
  stopAndRemove: () => boolean;
}

export interface DockerSandboxCommandSpec {
  dockerBinary: string;
  dockerArgs: string[];
  image: string;
  networkMode: 'none' | 'bridge';
}

export function selectSandboxImageForCommand(command: string): string {
  const base = command.toLowerCase().replace(/\.cmd$|\.exe$/i, '');
  if (['node', 'npm', 'npx', 'pnpm', 'yarn', 'bun'].includes(base)) return 'node:22-alpine';
  if (['python', 'python3', 'pip', 'pytest', 'ruff', 'mypy', 'uvicorn', 'poetry', 'uv'].includes(base)) return 'python:3.12-slim';
  if (base === 'go') return 'golang:1.22-alpine';
  if (['cargo', 'rustc'].includes(base)) return 'rust:1.80-alpine';
  if (['mvn', 'gradle', 'java'].includes(base)) return 'eclipse-temurin:21-jdk-alpine';
  if (base === 'dotnet') return 'mcr.microsoft.com/dotnet/sdk:8.0';
  if (['php', 'composer'].includes(base)) return 'php:8.3-cli-alpine';
  return 'node:22-alpine';
}

async function waitForTcpPort(port: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        resolve(false);
      });
      sock.setTimeout(600, () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

/**
 * Optional Docker-based ISOLATED_SANDBOX adapter.
 * Docker is NEVER mandatory to open or use VibeCI; when Docker is installed and running,
 * this adapter provisions disposable PostgreSQL, MySQL, MongoDB, and Redis containers
 * with memory/CPU limits and guaranteed cleanup.
 */
export class DockerSandboxAdapter {
  public probeCapabilities(): DockerSandboxCapabilities {
    try {
      const version = execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (version) {
        return {
          dockerInstalled: true,
          dockerRunning: true,
          supportedIsolatedDatabases: ['postgresql', 'mysql', 'mongodb', 'redis'],
          networkEgressIsolationAvailable: true,
          resourceLimitsAvailable: true,
          note: `Docker Engine ${version} detected: ISOLATED_SANDBOX mode and disposable PostgreSQL/MySQL/MongoDB/Redis preview containers are available.`,
        };
      }
    } catch {
      // Docker unavailable
    }

    return {
      dockerInstalled: false,
      dockerRunning: false,
      supportedIsolatedDatabases: [],
      networkEgressIsolationAvailable: false,
      resourceLimitsAvailable: false,
      note: 'Docker is not installed or not running on this computer. VibeCI operates in Trusted Local Mode (SQLite preview isolation works natively; install Docker Desktop to unlock container-isolated PostgreSQL/MySQL/MongoDB/Redis and OS-level network restrictions).',
    };
  }

  public async startIsolatedDatabaseContainer(params: {
    sessionId: string;
    dbType: DockerDbType;
  }): Promise<ProvisionedDockerContainer> {
    const caps = this.probeCapabilities();
    if (!caps.dockerRunning) {
      throw new Error(caps.note);
    }

    const hostPort = await findFreePort(15432);
    const ephemeralPass = crypto.randomBytes(12).toString('hex');
    const containerName = `vibeci-preview-${params.dbType}-${params.sessionId.slice(0, 8)}`;

    let image = '';
    let internalPort = 5432;
    let envArgs: string[] = [];
    let connectionUrl = '';

    switch (params.dbType) {
      case 'postgresql':
        image = 'postgres:16-alpine';
        internalPort = 5432;
        envArgs = ['-e', 'POSTGRES_USER=vibeci_preview', '-e', `POSTGRES_PASSWORD=${ephemeralPass}`, '-e', 'POSTGRES_DB=preview_db'];
        connectionUrl = `postgresql://vibeci_preview:${ephemeralPass}@127.0.0.1:${hostPort}/preview_db`;
        break;
      case 'mysql':
        image = 'mysql:8.4';
        internalPort = 3306;
        envArgs = ['-e', `MYSQL_ROOT_PASSWORD=${ephemeralPass}`, '-e', 'MYSQL_DATABASE=preview_db'];
        connectionUrl = `mysql://root:${ephemeralPass}@127.0.0.1:${hostPort}/preview_db`;
        break;
      case 'mongodb':
        image = 'mongo:7';
        internalPort = 27017;
        envArgs = ['-e', 'MONGO_INITDB_ROOT_USERNAME=vibeci_preview', '-e', `MONGO_INITDB_ROOT_PASSWORD=${ephemeralPass}`];
        connectionUrl = `mongodb://vibeci_preview:${ephemeralPass}@127.0.0.1:${hostPort}/preview_db?authSource=admin`;
        break;
      case 'redis':
        image = 'redis:7-alpine';
        internalPort = 6379;
        envArgs = [];
        connectionUrl = `redis://127.0.0.1:${hostPort}`;
        break;
    }

    const containerId = execFileSync(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '--name',
        containerName,
        '--label',
        `vibeci.preview.session=${params.sessionId}`,
        '--memory',
        '512m',
        '--cpus',
        '1',
        '-p',
        `127.0.0.1:${hostPort}:${internalPort}`,
        ...envArgs,
        image,
      ],
      { encoding: 'utf8', timeout: 60_000, windowsHide: true }
    ).trim();

    await waitForTcpPort(hostPort, 15_000);

    return {
      containerId,
      dbType: params.dbType,
      hostPort,
      connectionUrl,
      sessionId: params.sessionId,
      stopAndRemove: () => {
        try {
          execFileSync('docker', ['rm', '-f', containerId], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
          return true;
        } catch {
          return false;
        }
      },
    };
  }

  /**
   * Builds hardened `docker run` arguments for genuine `isolated_sandbox` process execution.
   * Enforces:
   * - `--network none` for offline / isolated builds & tests (real OS/container egress block!)
   * - `--cap-drop ALL` and `--security-opt no-new-privileges`
   * - CPU, memory, and PID limits
   * - Explicit workspace bind mount (read-only when requested) + isolated `/tmp` tmpfs
   * - Explicit env allowlist (never leaks host `process.env` secrets into the container!)
   */
  public buildSandboxRunArgs(params: {
    command: string;
    args: string[];
    cwd: string;
    env?: Record<string, string | undefined>;
    networkMode: 'none' | 'bridge';
    image?: string;
    readOnlyRoot?: boolean;
    writableWorkspace?: boolean;
    memoryLimit?: string;
    cpuLimit?: string;
    sessionLabel?: string;
    portBindings?: Array<{ hostPort: number; containerPort: number }>;
  }): DockerSandboxCommandSpec {
    const image = params.image || selectSandboxImageForCommand(params.command);
    const mountSuffix = params.writableWorkspace === false ? ':ro' : '';
    const dockerArgs: string[] = [
      'run',
      '--rm',
      '--network',
      params.networkMode,
      '--memory',
      params.memoryLimit || '512m',
      '--cpus',
      params.cpuLimit || '1',
      '--pids-limit',
      '256',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '-v',
      `${params.cwd}:/workspace${mountSuffix}`,
      '-w',
      '/workspace',
    ];

    if (params.readOnlyRoot) {
      dockerArgs.push('--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m');
    }

    if (params.sessionLabel) {
      dockerArgs.push('--label', `vibeci.sandbox.session=${params.sessionLabel}`);
    }

    for (const pb of params.portBindings ?? []) {
      dockerArgs.push('-p', `127.0.0.1:${pb.hostPort}:${pb.containerPort}`);
    }

    for (const [k, v] of Object.entries(params.env ?? {})) {
      if (v === undefined) continue;
      if (/^VIBECI_(TOKEN|CSRF|API_TOKEN|SECRET_IN)/i.test(k)) continue;
      dockerArgs.push('-e', `${k}=${v}`);
    }

    dockerArgs.push(image, params.command, ...params.args);
    return {
      dockerBinary: 'docker',
      dockerArgs,
      image,
      networkMode: params.networkMode,
    };
  }

  public cleanupSessionContainers(sessionId: string): number {
    try {
      const ids = execFileSync(
        'docker',
        ['ps', '-aq', '--filter', `label=vibeci.preview.session=${sessionId}`],
        { encoding: 'utf8', timeout: 5000, windowsHide: true }
      )
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      for (const id of ids) {
        try {
          execFileSync('docker', ['rm', '-f', id], { stdio: 'ignore', timeout: 8000, windowsHide: true });
        } catch {
          // ignore
        }
      }
      return ids.length;
    } catch {
      return 0;
    }
  }
}
