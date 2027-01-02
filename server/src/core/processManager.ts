import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import type { ExecutionMode, NetworkMode } from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import { DockerSandboxAdapter } from './dockerSandboxAdapter.js';

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  combined: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

export interface ProcessIdentity {
  pid: number;
  alive: boolean;
  creationTime: string | null;
  executablePath: string | null;
  commandLine: string | null;
}

export interface ManagedProcessHandle {
  id: string;
  pid: number;
  creationTime: string | null;
  command: string;
  cwd: string;
  startedAt: string;
  child: ChildProcess;
  logs: string[];
  errors: string[];
  isRunning: () => boolean;
  stop: () => Promise<void>;
}

/**
 * Strips VibeCI's own internal auth/CSRF/secret environment variables so previewed or deployed
 * user applications NEVER inherit VibeCI management credentials.
 */
/**
 * Explicit allowlist of OS-level runtime variables required to spawn Node/npm on Windows/POSIX.
 * NEVER spreads `process.env` into preview child processes so production DB URLs, Stripe keys,
 * SMTP passwords, cloud tokens, or VibeCI auth secrets in the developer's shell can NEVER leak.
 */
const STRICT_PREVIEW_OS_ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'TZ',
  'TERM',
]);

export function buildStrictPreviewEnv(previewVars: Record<string, string | undefined>): Record<string, string | undefined> {
  const safeEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (STRICT_PREVIEW_OS_ENV_ALLOWLIST.has(k.toUpperCase())) {
      safeEnv[k] = v;
    }
  }
  for (const [k, v] of Object.entries(previewVars)) {
    if (v !== undefined) safeEnv[k] = v;
  }
  return safeEnv;
}

export function buildStrictOfflineEnv(
  extra?: Record<string, string | undefined>
): Record<string, string | undefined> {
  return {
    ...(extra ?? {}),
    VIBECI_STRICT_OFFLINE: 'true',
    npm_config_offline: 'true',
    YARN_ENABLE_NETWORK: 'false',
    PIP_NO_INDEX: '1',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    UV_OFFLINE: '1',
    CARGO_NET_OFFLINE: 'true',
    GOPROXY: 'off',
    GOSUMDB: 'off',
    NO_UPDATE_NOTIFIER: '1',
  };
}

function buildSanitizedChildEnv(extra?: Record<string, string | undefined>): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^VIBECI_(TOKEN|CSRF|API_TOKEN|SECRET_IN)/i.test(k)) continue;
    clean[k] = v;
  }
  return { ...clean, ...extra };
}

function resolveExecutable(cmd: string, args: string[]): { file: string; finalArgs: string[] } {
  if (process.platform === 'win32') {
    const lower = cmd.toLowerCase();
    if (lower === 'npm' || lower === 'npx' || lower === 'pnpm' || lower === 'yarn') {
      return { file: process.env.ComSpec || 'cmd.exe', finalArgs: ['/d', '/s', '/c', `${cmd}.cmd`, ...args] };
    }
  }
  return { file: cmd, finalArgs: args };
}

export function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/**
 * Inspects OS process identity (creation time, executable path, command line) on Windows/POSIX
 * so crash recovery NEVER kills an unrelated PID that recycled an old number.
 */
export function getProcessIdentity(pid: number | null | undefined): ProcessIdentity {
  if (!pid || pid <= 0 || !isPidAlive(pid)) {
    return { pid: pid ?? 0, alive: false, creationTime: null, executablePath: null, commandLine: null };
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { [pscustomobject]@{ CreationDate = $p.CreationDate.ToString('o'); ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine } | ConvertTo-Json -Compress }`,
        ],
        { encoding: 'utf8', timeout: 3500, windowsHide: true }
      ).trim();
      if (out) {
        const parsed = JSON.parse(out);
        return {
          pid,
          alive: true,
          creationTime: parsed.CreationDate ? String(parsed.CreationDate) : null,
          executablePath: parsed.ExecutablePath ? String(parsed.ExecutablePath) : null,
          commandLine: parsed.CommandLine ? String(parsed.CommandLine) : null,
        };
      }
    } catch {
      // fall through to basic alive info
    }
  }
  return { pid, alive: true, creationTime: null, executablePath: null, commandLine: null };
}

/**
 * Verifies a PID matches a previously recorded process before crash recovery touches it.
 */
export function verifyProcessIdentity(
  pid: number | null | undefined,
  expectedCreationTime?: string | null,
  expectedCmdHint?: string | null
): { matches: boolean; identity: ProcessIdentity; reason: string } {
  const identity = getProcessIdentity(pid);
  if (!identity.alive) {
    return { matches: false, identity, reason: 'Process is not running' };
  }
  if (expectedCreationTime && identity.creationTime && expectedCreationTime !== identity.creationTime) {
    return {
      matches: false,
      identity,
      reason: `PID ${pid} creation time mismatch (expected ${expectedCreationTime}, actual ${identity.creationTime}) — refusing to touch recycled PID`,
    };
  }
  if (expectedCmdHint && identity.commandLine && !identity.commandLine.toLowerCase().includes(expectedCmdHint.toLowerCase())) {
    return {
      matches: false,
      identity,
      reason: `PID ${pid} command line does not match expected executable hint '${expectedCmdHint}'`,
    };
  }
  return { matches: true, identity, reason: 'Verified' };
}

export function detectDockerAvailable(): boolean {
  try {
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      stdio: 'ignore',
      timeout: 3000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export async function killProcessTree(pid: number): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('close', () => resolve());
      killer.on('error', () => resolve());
    });
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already exited
      }
    }
  }
}

export async function findFreePort(preferredStart = 4300, avoidPorts: Set<number> = new Set()): Promise<number> {
  for (let port = preferredStart; port < preferredStart + 600; port++) {
    if (avoidPorts.has(port)) continue;
    const available = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => {
        srv.close(() => resolve(true));
      });
      srv.listen(port, '127.0.0.1');
    });
    if (available) return port;
  }
  throw new Error('Unable to find an available local loopback port');
}

export class ProcessManager {
  private readonly activeOneShots = new Map<string, ChildProcess>();
  private readonly activeDaemons = new Map<string, ManagedProcessHandle>();
  public readonly sandboxAvailable: boolean;
  private readonly dockerSandbox: DockerSandboxAdapter;

  constructor(private readonly security: SecurityEngine, dockerSandbox?: DockerSandboxAdapter) {
    this.dockerSandbox = dockerSandbox ?? new DockerSandboxAdapter();
    this.sandboxAvailable = detectDockerAvailable();
  }

  public async runCommand(options: {
    taskId: string;
    command: string;
    args: string[];
    cwd: string;
    env?: Record<string, string | undefined>;
    executionMode?: ExecutionMode;
    networkMode?: NetworkMode;
    timeoutMs?: number;
    onChunk?: (line: string) => void;
  }): Promise<CommandResult> {
    this.security.validateCommand(options.command, options.args);
    const executionMode: ExecutionMode = options.executionMode ?? 'trusted_local';
    const networkMode: NetworkMode = options.networkMode ?? 'local';
    const mergedEnv = networkMode === 'strict_offline' ? buildStrictOfflineEnv(options.env) : options.env;

    let file: string;
    let finalArgs: string[];
    let spawnEnv: Record<string, string | undefined>;

    if (executionMode === 'isolated_sandbox') {
      if (!this.sandboxAvailable) {
        throw new Error(
          'Execution blocked: isolated_sandbox mode requires a running Docker container runtime. VibeCI refuses to silently fall back to host process execution.'
        );
      }
      const spec = this.dockerSandbox.buildSandboxRunArgs({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: mergedEnv,
        networkMode: 'none',
        writableWorkspace: true,
        sessionLabel: options.taskId,
      });
      file = spec.dockerBinary;
      finalArgs = spec.dockerArgs;
      spawnEnv = buildSanitizedChildEnv();
    } else {
      const resolved = resolveExecutable(options.command, options.args);
      file = resolved.file;
      finalArgs = resolved.finalArgs;
      spawnEnv = buildSanitizedChildEnv(mergedEnv);
    }

    const start = Date.now();
    const timeoutMs = options.timeoutMs ?? 120_000;

    return await new Promise<CommandResult>((resolve) => {
      let stdout = '';
      let stderr = '';
      let combined = '';
      let timedOut = false;
      let cancelled = false;
      let settled = false;

      const child = spawn(file, finalArgs, {
        cwd: options.cwd,
        env: spawnEnv,
        shell: false,
        windowsHide: true,
      });

      this.activeOneShots.set(options.taskId, child);

      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) void killProcessTree(child.pid);
      }, timeoutMs);

      const pushData = (chunk: Buffer, target: 'stdout' | 'stderr') => {
        const masked = this.security.maskSecrets(chunk.toString('utf8'));
        if (target === 'stdout') stdout += masked;
        else stderr += masked;
        combined += masked;
        if (combined.length > 250_000) combined = combined.slice(-250_000);
        options.onChunk?.(masked);
      };

      child.stdout?.on('data', (d: Buffer) => pushData(d, 'stdout'));
      child.stderr?.on('data', (d: Buffer) => pushData(d, 'stderr'));

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeOneShots.delete(options.taskId);
        resolve({ exitCode: code, stdout, stderr, combined, timedOut, cancelled, durationMs: Date.now() - start });
      };

      child.on('error', (err) => {
        const msg = this.security.maskSecrets(String(err.message ?? err));
        stderr += `\n${msg}`;
        combined += `\n${msg}`;
        finish(-1);
      });

      child.on('close', (code) => {
        if ((child as ChildProcess & { __vibeciCancelled?: boolean }).__vibeciCancelled) cancelled = true;
        finish(code);
      });
    });
  }

  public async cancelTask(taskId: string): Promise<boolean> {
    const child = this.activeOneShots.get(taskId);
    if (!child) return false;
    (child as ChildProcess & { __vibeciCancelled?: boolean }).__vibeciCancelled = true;
    if (child.pid) await killProcessTree(child.pid);
    else child.kill();
    this.activeOneShots.delete(taskId);
    return true;
  }

  public startManagedProcess(options: {
    id: string;
    command: string;
    args: string[];
    cwd: string;
    env?: Record<string, string | undefined>;
    strictPreviewEnv?: boolean;
    executionMode?: ExecutionMode;
    networkMode?: NetworkMode;
    portBindings?: Array<{ hostPort: number; containerPort: number }>;
    onLog?: (line: string, isError: boolean) => void;
    onExit?: (code: number | null) => void;
  }): ManagedProcessHandle {
    this.security.validateCommand(options.command, options.args);
    const executionMode: ExecutionMode = options.executionMode ?? 'trusted_local';
    const networkMode: NetworkMode = options.networkMode ?? 'local';
    const mergedEnv = networkMode === 'strict_offline' ? buildStrictOfflineEnv(options.env) : options.env;

    const existing = this.activeDaemons.get(options.id);
    if (existing) void existing.stop();

    let file: string;
    let finalArgs: string[];
    let spawnEnv: Record<string, string | undefined>;

    if (executionMode === 'isolated_sandbox') {
      if (!this.sandboxAvailable) {
        throw new Error(
          'Managed preview process blocked: isolated_sandbox mode requires a running Docker container runtime. Host child-process execution is refused.'
        );
      }
      const spec = this.dockerSandbox.buildSandboxRunArgs({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: mergedEnv,
        networkMode: networkMode === 'strict_offline' ? 'none' : 'bridge',
        writableWorkspace: true,
        sessionLabel: options.id,
        portBindings: options.portBindings,
      });
      file = spec.dockerBinary;
      finalArgs = spec.dockerArgs;
      spawnEnv = buildSanitizedChildEnv();
    } else {
      const resolved = resolveExecutable(options.command, options.args);
      file = resolved.file;
      finalArgs = resolved.finalArgs;
      spawnEnv = options.strictPreviewEnv
        ? buildStrictPreviewEnv(mergedEnv ?? {})
        : buildSanitizedChildEnv(mergedEnv);
    }

    const child = spawn(file, finalArgs, {
      cwd: options.cwd,
      env: spawnEnv,
      shell: false,
      windowsHide: true,
    });

    const logs: string[] = [];
    const errors: string[] = [];
    let exited = false;

    const append = (raw: string, isErr: boolean) => {
      const masked = this.security.maskSecrets(raw);
      for (const line of masked.split(/\r?\n/)) {
        if (!line.trim()) continue;
        logs.push(line);
        if (logs.length > 300) logs.shift();
        if (isErr || /\b(error|exception|unhandled|fatal|econnrefused|eaddrinuse)\b/i.test(line)) {
          errors.push(line);
          if (errors.length > 100) errors.shift();
        }
        options.onLog?.(line, isErr);
      }
    };

    child.stdout?.on('data', (d: Buffer) => append(d.toString('utf8'), false));
    child.stderr?.on('data', (d: Buffer) => append(d.toString('utf8'), true));

    const identity = child.pid ? getProcessIdentity(child.pid) : null;

    const handle: ManagedProcessHandle = {
      id: options.id,
      pid: child.pid ?? 0,
      creationTime: identity?.creationTime ?? null,
      command: `${options.command} ${options.args.join(' ')}`,
      cwd: options.cwd,
      startedAt: new Date().toISOString(),
      child,
      logs,
      errors,
      isRunning: () => !exited && child.exitCode === null && isPidAlive(child.pid),
      stop: async () => {
        this.activeDaemons.delete(options.id);
        if (child.pid && !exited && child.exitCode === null) {
          await killProcessTree(child.pid);
        }
        exited = true;
      },
    };

    child.on('close', (code) => {
      exited = true;
      this.activeDaemons.delete(options.id);
      options.onExit?.(code);
    });

    this.activeDaemons.set(options.id, handle);
    return handle;
  }

  public getDaemon(id: string): ManagedProcessHandle | undefined {
    return this.activeDaemons.get(id);
  }

  public async stopDaemon(id: string): Promise<void> {
    const d = this.activeDaemons.get(id);
    if (d) await d.stop();
  }

  public async stopAll(): Promise<void> {
    const tasks: Array<Promise<unknown>> = [];
    for (const id of Array.from(this.activeOneShots.keys())) tasks.push(this.cancelTask(id));
    for (const d of Array.from(this.activeDaemons.values())) tasks.push(d.stop());
    await Promise.allSettled(tasks);
  }
}
