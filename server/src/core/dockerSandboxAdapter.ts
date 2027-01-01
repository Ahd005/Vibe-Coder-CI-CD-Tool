import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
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
  stopAndRemove: () => void;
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

    return {
      containerId,
      dbType: params.dbType,
      hostPort,
      connectionUrl,
      sessionId: params.sessionId,
      stopAndRemove: () => {
        try {
          execFileSync('docker', ['rm', '-f', containerId], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
        } catch {
          // already removed
        }
      },
    };
  }
}
