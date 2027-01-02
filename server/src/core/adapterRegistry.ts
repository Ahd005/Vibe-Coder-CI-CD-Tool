import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type {
  ApplicationComponent,
  CapabilitySupportStatus,
  DetectedCommand,
  ToolchainProbeResult,
} from '../types.js';

export interface AdapterInspectionResult {
  adapterId: string;
  component: ApplicationComponent;
  commands: DetectedCommand[];
  databases: string[];
  externalIntegrations: string[];
  entryPoints: string[];
  missingConfigs: Array<{ severity: 'Critical' | 'High' | 'Medium' | 'Low' | 'Informational'; item: string; recommendation: string }>;
}

export interface TechnologyAdapter {
  id: string;
  name: string;
  priority: 1 | 2;
  supportedVersions: string;
  requiredToolchains: string[];
  limitations: string[];
  detect(dirAbs: string, relDir: string): boolean;
  inspect(dirAbs: string, relDir: string, toolchains: Map<string, ToolchainProbeResult>): AdapterInspectionResult;
}

const TOOLCHAIN_SPECS: Array<{ name: string; binaries: string[]; versionArgs: string[]; setupHint: string }> = [
  { name: 'node', binaries: ['node'], versionArgs: ['--version'], setupHint: 'Install Node.js 22+ LTS from https://nodejs.org/' },
  { name: 'npm', binaries: ['npm'], versionArgs: ['--version'], setupHint: 'Included with Node.js (https://nodejs.org/)' },
  { name: 'pnpm', binaries: ['pnpm'], versionArgs: ['--version'], setupHint: 'Enable via `corepack enable` or `npm i -g pnpm`' },
  { name: 'yarn', binaries: ['yarn'], versionArgs: ['--version'], setupHint: 'Enable via `corepack enable` or `npm i -g yarn`' },
  { name: 'bun', binaries: ['bun'], versionArgs: ['--version'], setupHint: 'Install Bun from https://bun.sh/' },
  { name: 'python', binaries: ['python3', 'python'], versionArgs: ['--version'], setupHint: 'Install Python 3.10+ from https://python.org/' },
  { name: 'uv', binaries: ['uv'], versionArgs: ['--version'], setupHint: 'Install uv from https://docs.astral.sh/uv/' },
  { name: 'poetry', binaries: ['poetry'], versionArgs: ['--version'], setupHint: 'Install Poetry from https://python-poetry.org/' },
  { name: 'pytest', binaries: ['pytest'], versionArgs: ['--version'], setupHint: 'Install pytest via `pip install pytest`' },
  { name: 'ruff', binaries: ['ruff'], versionArgs: ['--version'], setupHint: 'Install Ruff via `pip install ruff`' },
  { name: 'mypy', binaries: ['mypy'], versionArgs: ['--version'], setupHint: 'Install mypy via `pip install mypy`' },
  { name: 'go', binaries: ['go'], versionArgs: ['version'], setupHint: 'Install Go 1.21+ from https://go.dev/dl/' },
  { name: 'cargo', binaries: ['cargo'], versionArgs: ['--version'], setupHint: 'Install Rust & Cargo via https://rustup.rs/' },
  { name: 'java', binaries: ['java'], versionArgs: ['-version'], setupHint: 'Install JDK 17+ (Adoptium Temurin)' },
  { name: 'mvn', binaries: ['mvn'], versionArgs: ['--version'], setupHint: 'Install Apache Maven' },
  { name: 'gradle', binaries: ['gradle'], versionArgs: ['--version'], setupHint: 'Install Gradle or include gradlew wrapper' },
  { name: 'dotnet', binaries: ['dotnet'], versionArgs: ['--version'], setupHint: 'Install .NET 8+ SDK from https://dotnet.microsoft.com/' },
  { name: 'php', binaries: ['php'], versionArgs: ['--version'], setupHint: 'Install PHP 8.2+' },
  { name: 'composer', binaries: ['composer'], versionArgs: ['--version'], setupHint: 'Install Composer from https://getcomposer.org/' },
  { name: 'ruby', binaries: ['ruby'], versionArgs: ['--version'], setupHint: 'Install Ruby 3.2+' },
  { name: 'mix', binaries: ['mix'], versionArgs: ['--version'], setupHint: 'Install Elixir & Mix' },
  { name: 'flutter', binaries: ['flutter'], versionArgs: ['--version'], setupHint: 'Install Flutter SDK' },
];

function probeSingleBinary(bin: string, versionArgs: string[]): { ok: boolean; version: string | null; path: string | null } {
  const isWin = process.platform === 'win32';
  const isCmdBatch = isWin && ['npm', 'pnpm', 'yarn', 'mvn', 'gradle'].includes(bin);
  const execBin = isCmdBatch ? (process.env.ComSpec || 'cmd.exe') : bin;
  const execArgs = isCmdBatch ? ['/d', '/s', '/c', `${bin}.cmd`, ...versionArgs] : versionArgs;
  try {
    const out = execFileSync(execBin, execArgs, {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const firstLine = (out || '').trim().split(/\r?\n/)[0]?.trim() || 'installed';
    return { ok: true, version: firstLine.slice(0, 80), path: bin };
  } catch (err: any) {
    // java -version writes to stderr and exits 0; catch handles ENOENT or non-zero
    if (err?.status === 0 && typeof err?.stderr === 'string' && err.stderr.trim()) {
      const firstLine = err.stderr.trim().split(/\r?\n/)[0]?.trim() || 'installed';
      return { ok: true, version: firstLine.slice(0, 80), path: bin };
    }
    return { ok: false, version: null, path: null };
  }
}

function componentIdFor(relDir: string, suffix: string): string {
  const clean = relDir === '.' ? 'root' : relDir.replace(/[^a-zA-Z0-9_-]+/g, '-');
  return `${clean}-${suffix}`;
}

export class AdapterRegistry {
  private readonly adapters: TechnologyAdapter[] = [];
  private toolchainCache: Map<string, ToolchainProbeResult> | null = null;

  constructor() {
    this.registerDefaults();
  }

  public probeToolchains(forceRefresh = false, overrides?: Record<string, boolean>): Map<string, ToolchainProbeResult> {
    if (!this.toolchainCache || forceRefresh) {
      const map = new Map<string, ToolchainProbeResult>();
      for (const spec of TOOLCHAIN_SPECS) {
        let found: ToolchainProbeResult = {
          name: spec.name,
          available: false,
          version: null,
          executablePath: null,
          setupHint: spec.setupHint,
        };
        for (const bin of spec.binaries) {
          const probe = probeSingleBinary(bin, spec.versionArgs);
          if (probe.ok) {
            found = {
              name: spec.name,
              available: true,
              version: probe.version,
              executablePath: probe.path,
              setupHint: spec.setupHint,
            };
            break;
          }
        }
        map.set(spec.name, found);
      }
      this.toolchainCache = map;
    }

    if (overrides && Object.keys(overrides).length > 0) {
      const cloned = new Map(this.toolchainCache);
      for (const [k, avail] of Object.entries(overrides)) {
        const cur = cloned.get(k) ?? { name: k, available: avail, version: null, executablePath: null, setupHint: `Install ${k}` };
        cloned.set(k, { ...cur, available: avail, version: avail ? cur.version ?? 'mocked' : null });
      }
      return cloned;
    }
    return this.toolchainCache;
  }

  public listAdapters(): Array<{
    id: string;
    name: string;
    priority: 1 | 2;
    supportedVersions: string;
    requiredToolchains: string[];
    limitations: string[];
    toolchainsAvailable: boolean;
    status: CapabilitySupportStatus;
  }> {
    const tc = this.probeToolchains();
    return this.adapters.map((a) => {
      const hasAny = a.requiredToolchains.length === 0 || a.requiredToolchains.some((t) => tc.get(t)?.available);
      const status: CapabilitySupportStatus =
        a.priority === 1 ? (hasAny ? 'FIRST_CLASS' : 'UNAVAILABLE') : 'DETECTED_ONLY';
      return {
        id: a.id,
        name: a.name,
        priority: a.priority,
        supportedVersions: a.supportedVersions,
        requiredToolchains: a.requiredToolchains,
        limitations: a.limitations,
        toolchainsAvailable: hasAny,
        status,
      };
    });
  }

  public inspectDirectory(
    dirAbs: string,
    relDir: string,
    toolchainOverrides?: Record<string, boolean>
  ): AdapterInspectionResult[] {
    const toolchains = this.probeToolchains(false, toolchainOverrides);
    const matches: AdapterInspectionResult[] = [];
    for (const adapter of this.adapters) {
      if (adapter.detect(dirAbs, relDir)) {
        matches.push(adapter.inspect(dirAbs, relDir, toolchains));
      }
    }
    return matches;
  }

  private registerDefaults(): void {
    // 1. Node.js / JS / TS (npm, pnpm, yarn, bun; React, Vite, Next.js, Vue, Angular, Svelte, Express, NestJS, Fastify, Workers, CLI)
    this.adapters.push({
      id: 'nodejs-js-ts',
      name: 'Node.js / TypeScript Ecosystem',
      priority: 1,
      supportedVersions: 'Node.js 18–26 LTS',
      requiredToolchains: ['node'],
      limitations: ['Uses host Node.js runtime; pnpm/yarn/bun commands require that package manager on PATH.'],
      detect: (dirAbs) => fs.existsSync(path.join(dirAbs, 'package.json')),
      inspect: (dirAbs, relDir, toolchains) => {
        const pkgPath = path.join(dirAbs, 'package.json');
        const prefix = relDir === '.' ? '' : `${relDir}: `;
        const compId = componentIdFor(relDir, 'node');
        const commands: DetectedCommand[] = [];
        const databases: string[] = [];
        const externalIntegrations: string[] = [];
        const entryPoints: string[] = [];
        const missingConfigs: AdapterInspectionResult['missingConfigs'] = [];
        const languages: string[] = ['JavaScript'];
        const frameworks: string[] = ['Node.js'];
        const testFrameworks: string[] = [];

        const nodeTc = toolchains.get('node');
        const nodeAvail = Boolean(nodeTc?.available);

        let pkg: Record<string, any> = {};
        try {
          pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        } catch {
          missingConfigs.push({
            severity: 'High',
            item: `Malformed ${relDir}/package.json`,
            recommendation: 'Fix JSON syntax errors in package.json so VibeCI can detect dependencies and scripts.',
          });
        }

        const deps: Record<string, string> = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        const scripts: Record<string, string> = pkg.scripts ?? {};
        if (deps.typescript || fs.existsSync(path.join(dirAbs, 'tsconfig.json'))) languages.push('TypeScript');

        const addFw = (dep: string, label: string) => { if (deps[dep] && !frameworks.includes(label)) frameworks.push(label); };
        const addDb = (dep: string, label: string) => { if (deps[dep] && !databases.includes(label)) databases.push(label); };
        const addTest = (dep: string, label: string) => { if (deps[dep] && !testFrameworks.includes(label)) testFrameworks.push(label); };

        addFw('react', 'React');
        addFw('next', 'Next.js');
        addFw('vite', 'Vite');
        addFw('vue', 'Vue');
        addFw('nuxt', 'Nuxt');
        addFw('@angular/core', 'Angular');
        addFw('svelte', 'Svelte');
        addFw('express', 'Express');
        addFw('@nestjs/core', 'NestJS');
        addFw('fastify', 'Fastify');
        addFw('koa', 'Koa');
        addFw('hono', 'Hono');
        addFw('graphql', 'GraphQL');
        addFw('@apollo/server', 'Apollo GraphQL');

        addDb('pg', 'PostgreSQL');
        addDb('postgres', 'PostgreSQL');
        addDb('@supabase/supabase-js', 'PostgreSQL');
        addDb('mysql2', 'MySQL');
        addDb('mysql', 'MySQL');
        addDb('mariadb', 'MariaDB');
        addDb('mongodb', 'MongoDB');
        addDb('mongoose', 'MongoDB');
        addDb('sqlite3', 'SQLite');
        addDb('better-sqlite3', 'SQLite');
        addDb('redis', 'Redis');
        addDb('ioredis', 'Redis');
        addDb('mssql', 'Microsoft SQL Server');
        addDb('tedious', 'Microsoft SQL Server');

        addTest('vitest', 'Vitest');
        addTest('jest', 'Jest');
        addTest('mocha', 'Mocha');
        addTest('playwright', 'Playwright');
        addTest('@playwright/test', 'Playwright');
        addTest('cypress', 'Cypress');
        addTest('supertest', 'Supertest');

        if (deps.stripe || deps.razorpay) externalIntegrations.push('payment');
        if (deps.nodemailer || deps['@sendgrid/mail'] || deps['@getbrevo/brevo'] || deps.resend) externalIntegrations.push('email');
        if (deps.twilio) externalIntegrations.push('sms');
        if (deps['@aws-sdk/client-s3'] || deps.cloudinary) externalIntegrations.push('storage');
        if (deps.bullmq || deps.bull || deps.agenda || deps['node-cron'] || deps.cron) externalIntegrations.push('queue');

        const pm = fs.existsSync(path.join(dirAbs, 'bun.lockb')) || fs.existsSync(path.join(dirAbs, 'bun.lock'))
          ? 'bun'
          : fs.existsSync(path.join(dirAbs, 'pnpm-lock.yaml'))
          ? 'pnpm'
          : fs.existsSync(path.join(dirAbs, 'yarn.lock'))
          ? 'yarn'
          : 'npm';
        const pmTc = toolchains.get(pm);
        const pmAvail = Boolean(pmTc?.available);

        if (Object.keys(deps).length > 0 && !fs.existsSync(path.join(dirAbs, 'node_modules'))) {
          commands.push({
            id: `${compId}-install`,
            componentId: compId,
            adapterId: 'nodejs-js-ts',
            label: `${prefix}Install Dependencies (${pm})`,
            stageType: 'install',
            command: pm,
            args: ['install'],
            cwd: dirAbs,
            requiresApproval: true,
            requiredRuntime: pm,
            runtimeAvailable: pmAvail,
            setupInstructions: pmTc?.setupHint,
          });
        }

        const addScriptCmd = (scriptKey: string, stageType: DetectedCommand['stageType'], label: string) => {
          if (!scripts[scriptKey]) return;
          if (stageType === 'test' && scripts[scriptKey].includes('no test specified')) return;
          commands.push({
            id: `${compId}-${stageType}-${scriptKey}`,
            componentId: compId,
            adapterId: 'nodejs-js-ts',
            label: `${prefix}${label}`,
            stageType,
            command: pm,
            args: scriptKey === 'test' ? ['test'] : ['run', scriptKey],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: pm,
            runtimeAvailable: pmAvail,
            setupInstructions: pmTc?.setupHint,
          });
        };

        addScriptCmd('format:check', 'format', 'Format Check');
        addScriptCmd('lint', 'lint', 'Lint');
        addScriptCmd('typecheck', 'typecheck', 'Type Check');
        addScriptCmd('build', 'build', 'Build');
        addScriptCmd('test', 'test', 'Test Suite');

        const isFrontend = frameworks.some((f) => ['React', 'Next.js', 'Vue', 'Nuxt', 'Angular', 'Svelte', 'Vite'].includes(f));
        const isGraphQL = frameworks.some((f) => ['GraphQL', 'Apollo GraphQL'].includes(f));
        const isExplicitBackend = frameworks.some((f) => ['Express', 'NestJS', 'Fastify', 'Koa', 'Hono', 'Apollo GraphQL'].includes(f));
        const hasWorker = Boolean(scripts.worker || deps.bullmq || deps.bull || deps['node-cron'] || deps.cron || /worker|queue|cron/i.test(String(pkg.name || '')));
        const isScheduled = Boolean(deps['node-cron'] || deps.cron || scripts.cron || scripts.schedule || /cron|schedul/i.test(String(pkg.name || '')));
        const isCli = Boolean(pkg.bin) && !isFrontend && !isExplicitBackend;

        let kind: ApplicationComponent['kind'] = 'unknown';
        if (isCli) kind = 'cli';
        else if (isScheduled && !isExplicitBackend && !isFrontend) kind = 'scheduled_job';
        else if (hasWorker && !isExplicitBackend && !isFrontend) kind = 'worker';
        else if (isFrontend && isExplicitBackend) kind = 'fullstack';
        else if (frameworks.includes('Next.js') || frameworks.includes('Nuxt')) kind = 'fullstack';
        else if (isFrontend) kind = 'frontend';
        else if (isGraphQL) kind = 'graphql_api';
        else if (isExplicitBackend || pkg.main || scripts.start) kind = 'backend_api';
        else kind = 'library';

        if (scripts.worker) {
          addScriptCmd('worker', 'start_worker', 'Start Background Worker');
        }
        if (scripts.start) {
          const st: DetectedCommand['stageType'] =
            kind === 'frontend'
              ? 'start_frontend'
              : kind === 'worker' || kind === 'scheduled_job'
              ? 'start_worker'
              : kind === 'cli'
              ? 'run_cli'
              : 'start_backend';
          addScriptCmd('start', st, 'Start App');
        } else if (scripts.dev && (isFrontend || kind === 'fullstack')) {
          addScriptCmd('dev', 'start_frontend', 'Start Dev Frontend');
        } else if (scripts.dev && (kind === 'backend_api' || kind === 'graphql_api')) {
          addScriptCmd('dev', 'start_backend', 'Start Dev Backend');
        }

        if (pkg.main) entryPoints.push(path.join(relDir === '.' ? '' : relDir, pkg.main).replace(/\\/g, '/'));

        const execStatus: CapabilitySupportStatus = nodeAvail && pmAvail ? 'FIRST_CLASS' : 'UNAVAILABLE';
        const component: ApplicationComponent = {
          id: compId,
          name: String(pkg.name || (relDir === '.' ? path.basename(dirAbs) : relDir)),
          relativePath: relDir,
          kind,
          adapterId: 'nodejs-js-ts',
          languages,
          frameworks,
          packageManager: pm,
          runtime: nodeTc?.version ?? 'Node.js',
          runtimeAvailable: nodeAvail && pmAvail,
          supportStatus: execStatus,
          capabilities: {
            build: scripts.build ? execStatus : 'DETECTED_ONLY',
            test: scripts.test && !scripts.test.includes('no test specified') ? execStatus : 'DETECTED_ONLY',
            lint: scripts.lint ? execStatus : 'DETECTED_ONLY',
            typecheck: scripts.typecheck ? execStatus : 'DETECTED_ONLY',
            preview: scripts.start || scripts.dev ? execStatus : 'UNSUPPORTED',
            security: pmAvail ? (pm === 'npm' ? 'FIRST_CLASS' : 'PARTIALLY_SUPPORTED') : 'UNAVAILABLE',
            deploy: execStatus,
          },
          databases,
          entryPoints,
          testFrameworks,
          apiSpecFiles: [],
          graphqlSchemas: [],
          dependsOn: [],
          notes: pmAvail ? [] : [`Package manager '${pm}' is not installed on PATH (${pmTc?.setupHint ?? 'install it'}).`],
        };

        return { adapterId: 'nodejs-js-ts', component, commands, databases, externalIntegrations, entryPoints, missingConfigs };
      },
    });

    // 2. Python (pip, uv, poetry; FastAPI, Django, Flask; pytest, ruff, mypy)
    this.adapters.push({
      id: 'python',
      name: 'Python (FastAPI / Django / Flask / pytest)',
      priority: 1,
      supportedVersions: 'Python 3.10+',
      requiredToolchains: ['python'],
      limitations: ['Requires local Python 3.x (and pytest/ruff/mypy when configured) on PATH or inside .venv.'],
      detect: (dirAbs) =>
        fs.existsSync(path.join(dirAbs, 'pyproject.toml')) ||
        fs.existsSync(path.join(dirAbs, 'requirements.txt')) ||
        fs.existsSync(path.join(dirAbs, 'manage.py')),
      inspect: (dirAbs, relDir, toolchains) => {
        const compId = componentIdFor(relDir, 'python');
        const prefix = relDir === '.' ? '' : `${relDir}: `;
        const pyTc = toolchains.get('python');
        const pyAvail = Boolean(pyTc?.available);
        const pyBin = pyTc?.executablePath || 'python';
        const uvAvail = Boolean(toolchains.get('uv')?.available);
        const poetryAvail = Boolean(toolchains.get('poetry')?.available);
        const ruffAvail = Boolean(toolchains.get('ruff')?.available);
        const mypyAvail = Boolean(toolchains.get('mypy')?.available);
        const pytestAvail = Boolean(toolchains.get('pytest')?.available);

        let manifestText = '';
        for (const f of ['pyproject.toml', 'requirements.txt']) {
          const p = path.join(dirAbs, f);
          if (fs.existsSync(p)) manifestText += '\n' + fs.readFileSync(p, 'utf8').toLowerCase();
        }

        const pm = fs.existsSync(path.join(dirAbs, 'uv.lock'))
          ? 'uv'
          : fs.existsSync(path.join(dirAbs, 'poetry.lock')) || manifestText.includes('[tool.poetry]')
          ? 'poetry'
          : 'pip';

        const frameworks: string[] = ['Python'];
        const databases: string[] = [];
        const testFrameworks: string[] = [];
        const externalIntegrations: string[] = [];
        const entryPoints: string[] = [];
        const commands: DetectedCommand[] = [];
        const missingConfigs: AdapterInspectionResult['missingConfigs'] = [];

        if (manifestText.includes('fastapi')) frameworks.push('FastAPI');
        if (manifestText.includes('django') || fs.existsSync(path.join(dirAbs, 'manage.py'))) frameworks.push('Django');
        if (manifestText.includes('flask')) frameworks.push('Flask');
        if (manifestText.includes('celery') || manifestText.includes('rq') || manifestText.includes('apscheduler')) {
          externalIntegrations.push('queue');
        }
        if (manifestText.includes('psycopg') || manifestText.includes('asyncpg') || manifestText.includes('postgres')) databases.push('PostgreSQL');
        if (manifestText.includes('pymysql') || manifestText.includes('mysqlclient')) databases.push('MySQL');
        if (manifestText.includes('pymongo') || manifestText.includes('motor')) databases.push('MongoDB');
        if (manifestText.includes('redis')) databases.push('Redis');
        if (manifestText.includes('sqlite') || manifestText.includes('aiosqlite')) databases.push('SQLite');
        if (manifestText.includes('pytest') || fs.existsSync(path.join(dirAbs, 'tests'))) testFrameworks.push('pytest');

        if (!pyAvail) {
          missingConfigs.push({
            severity: 'High',
            item: 'Python runtime not installed on this computer',
            recommendation: pyTc?.setupHint ?? 'Install Python 3.10+ and ensure python/python3 is on PATH.',
          });
        }

        if (fs.existsSync(path.join(dirAbs, 'requirements.txt')) || fs.existsSync(path.join(dirAbs, 'pyproject.toml'))) {
          const installCmd = pm === 'uv' && uvAvail ? 'uv' : pm === 'poetry' && poetryAvail ? 'poetry' : pyBin;
          const installArgs =
            installCmd === 'uv'
              ? ['sync']
              : installCmd === 'poetry'
              ? ['install']
              : fs.existsSync(path.join(dirAbs, 'requirements.txt'))
              ? ['-m', 'pip', 'install', '-r', 'requirements.txt']
              : ['-m', 'pip', 'install', '-e', '.'];
          commands.push({
            id: `${compId}-install`,
            componentId: compId,
            adapterId: 'python',
            label: `${prefix}Install Python Dependencies (${pm})`,
            stageType: 'install',
            command: installCmd,
            args: installArgs,
            cwd: dirAbs,
            requiresApproval: true,
            requiredRuntime: 'python',
            runtimeAvailable: pyAvail,
            setupInstructions: pyTc?.setupHint,
          });
        }

        if (manifestText.includes('ruff') || fs.existsSync(path.join(dirAbs, 'ruff.toml'))) {
          commands.push({
            id: `${compId}-lint`,
            componentId: compId,
            adapterId: 'python',
            label: `${prefix}Python Lint (Ruff)`,
            stageType: 'lint',
            command: 'ruff',
            args: ['check', '.'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'ruff',
            runtimeAvailable: ruffAvail,
            setupInstructions: toolchains.get('ruff')?.setupHint,
          });
        }

        if (manifestText.includes('mypy')) {
          commands.push({
            id: `${compId}-typecheck`,
            componentId: compId,
            adapterId: 'python',
            label: `${prefix}Python Type Check (mypy)`,
            stageType: 'typecheck',
            command: 'mypy',
            args: ['.'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'mypy',
            runtimeAvailable: mypyAvail,
            setupInstructions: toolchains.get('mypy')?.setupHint,
          });
        }

        // Syntax/bytecode build verification for Python
        commands.push({
          id: `${compId}-build`,
          componentId: compId,
          adapterId: 'python',
          label: `${prefix}Python Bytecode Compile Check`,
          stageType: 'build',
          command: pyBin,
          args: ['-m', 'compileall', '-q', '.'],
          cwd: dirAbs,
          requiresApproval: false,
          requiredRuntime: 'python',
          runtimeAvailable: pyAvail,
          setupInstructions: pyTc?.setupHint,
        });

        const hasTests =
          testFrameworks.includes('pytest') ||
          fs.existsSync(path.join(dirAbs, 'tests')) ||
          fs.existsSync(path.join(dirAbs, 'manage.py'));
        if (hasTests) {
          const isDjangoManage = fs.existsSync(path.join(dirAbs, 'manage.py'));
          commands.push({
            id: `${compId}-test`,
            componentId: compId,
            adapterId: 'python',
            label: `${prefix}${isDjangoManage ? 'Django Test Suite' : 'Python Test Suite (pytest)'}`,
            stageType: 'test',
            command: isDjangoManage ? pyBin : pytestAvail ? 'pytest' : pyBin,
            args: isDjangoManage ? ['manage.py', 'test'] : pytestAvail ? ['-q'] : ['-m', 'pytest', '-q'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'python',
            runtimeAvailable: pyAvail,
            setupInstructions: pyTc?.setupHint,
          });
        }

        if (frameworks.includes('FastAPI')) {
          const mainPy = fs.existsSync(path.join(dirAbs, 'app', 'main.py')) ? 'app.main:app' : 'main:app';
          entryPoints.push(mainPy.replace(':', '.py:'));
          commands.push({
            id: `${compId}-start`,
            componentId: compId,
            adapterId: 'python',
            label: `${prefix}Start FastAPI Server`,
            stageType: 'start_backend',
            command: pyBin,
            args: ['-m', 'uvicorn', mainPy, '--host', '127.0.0.1'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'python',
            runtimeAvailable: pyAvail,
            setupInstructions: pyTc?.setupHint,
          });
        } else if (frameworks.includes('Django') && fs.existsSync(path.join(dirAbs, 'manage.py'))) {
          entryPoints.push('manage.py');
          commands.push({
            id: `${compId}-start`,
            componentId: compId,
            adapterId: 'python',
            label: `${prefix}Start Django Server`,
            stageType: 'start_backend',
            command: pyBin,
            args: ['manage.py', 'runserver', '127.0.0.1:8000', '--noreload'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'python',
            runtimeAvailable: pyAvail,
            setupInstructions: pyTc?.setupHint,
          });
        } else if (frameworks.includes('Flask')) {
          entryPoints.push('app.py');
          commands.push({
            id: `${compId}-start`,
            componentId: compId,
            adapterId: 'python',
            label: `${prefix}Start Flask Server`,
            stageType: 'start_backend',
            command: pyBin,
            args: ['-m', 'flask', 'run', '--host=127.0.0.1'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'python',
            runtimeAvailable: pyAvail,
            setupInstructions: pyTc?.setupHint,
          });
        }

        const kind: ApplicationComponent['kind'] = frameworks.includes('Django')
          ? 'fullstack'
          : frameworks.includes('FastAPI') || frameworks.includes('Flask')
          ? 'backend_api'
          : externalIntegrations.includes('queue')
          ? 'worker'
          : 'cli';

        const status: CapabilitySupportStatus = pyAvail ? 'FIRST_CLASS' : 'UNAVAILABLE';
        const component: ApplicationComponent = {
          id: compId,
          name: relDir === '.' ? path.basename(dirAbs) : relDir,
          relativePath: relDir,
          kind,
          adapterId: 'python',
          languages: ['Python'],
          frameworks,
          packageManager: pm,
          runtime: pyTc?.version ?? 'Python (not installed)',
          runtimeAvailable: pyAvail,
          supportStatus: status,
          capabilities: {
            build: status,
            test: hasTests ? status : 'DETECTED_ONLY',
            lint: manifestText.includes('ruff') ? (ruffAvail ? 'FIRST_CLASS' : 'UNAVAILABLE') : 'DETECTED_ONLY',
            typecheck: manifestText.includes('mypy') ? (mypyAvail ? 'FIRST_CLASS' : 'UNAVAILABLE') : 'DETECTED_ONLY',
            preview: commands.some((c) => c.stageType === 'start_backend') ? (pyAvail ? 'PARTIALLY_SUPPORTED' : 'UNAVAILABLE') : 'UNSUPPORTED',
            security: 'PARTIALLY_SUPPORTED',
            deploy: pyAvail ? 'PARTIALLY_SUPPORTED' : 'UNAVAILABLE',
          },
          databases,
          entryPoints,
          testFrameworks,
          apiSpecFiles: [],
          graphqlSchemas: [],
          dependsOn: [],
          notes: pyAvail ? [] : [pyTc?.setupHint ?? 'Install Python 3.10+ to execute Python stages.'],
        };

        return { adapterId: 'python', component, commands, databases, externalIntegrations, entryPoints, missingConfigs };
      },
    });

    // 3. Go (go.mod -> go vet, go build, go test, go mod verify)
    this.adapters.push({
      id: 'go',
      name: 'Go (go.mod / go build / go test / go vet)',
      priority: 1,
      supportedVersions: 'Go 1.21+',
      requiredToolchains: ['go'],
      limitations: ['Requires Go toolchain installed locally on PATH.'],
      detect: (dirAbs) => fs.existsSync(path.join(dirAbs, 'go.mod')),
      inspect: (dirAbs, relDir, toolchains) => {
        const compId = componentIdFor(relDir, 'go');
        const prefix = relDir === '.' ? '' : `${relDir}: `;
        const goTc = toolchains.get('go');
        const goAvail = Boolean(goTc?.available);
        const goMod = fs.readFileSync(path.join(dirAbs, 'go.mod'), 'utf8');
        const modMatch = goMod.match(/^module\s+(\S+)/m);
        const frameworks = ['Go'];
        const databases: string[] = [];
        if (/gin-gonic\/gin/i.test(goMod)) frameworks.push('Gin');
        if (/labstack\/echo/i.test(goMod)) frameworks.push('Echo');
        if (/gofiber\/fiber/i.test(goMod)) frameworks.push('Fiber');
        if (/pgx|lib\/pq/i.test(goMod)) databases.push('PostgreSQL');
        if (/go-sql-driver\/mysql/i.test(goMod)) databases.push('MySQL');
        if (/mongo-driver/i.test(goMod)) databases.push('MongoDB');
        if (/go-redis/i.test(goMod)) databases.push('Redis');
        if (/sqlite/i.test(goMod)) databases.push('SQLite');

        const missingConfigs: AdapterInspectionResult['missingConfigs'] = [];
        if (!goAvail) {
          missingConfigs.push({
            severity: 'High',
            item: 'Go toolchain not installed on this computer',
            recommendation: goTc?.setupHint ?? 'Install Go from https://go.dev/dl/',
          });
        }

        const commands: DetectedCommand[] = [
          {
            id: `${compId}-vet`,
            componentId: compId,
            adapterId: 'go',
            label: `${prefix}Go Vet`,
            stageType: 'lint',
            command: 'go',
            args: ['vet', './...'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'go',
            runtimeAvailable: goAvail,
            setupInstructions: goTc?.setupHint,
          },
          {
            id: `${compId}-build`,
            componentId: compId,
            adapterId: 'go',
            label: `${prefix}Go Build`,
            stageType: 'build',
            command: 'go',
            args: ['build', './...'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'go',
            runtimeAvailable: goAvail,
            setupInstructions: goTc?.setupHint,
          },
          {
            id: `${compId}-test`,
            componentId: compId,
            adapterId: 'go',
            label: `${prefix}Go Test Suite`,
            stageType: 'test',
            command: 'go',
            args: ['test', './...'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'go',
            runtimeAvailable: goAvail,
            setupInstructions: goTc?.setupHint,
          },
        ];

        const hasMainGo = fs.existsSync(path.join(dirAbs, 'main.go')) || fs.existsSync(path.join(dirAbs, 'cmd'));
        const isApi = frameworks.length > 1 || (fs.existsSync(path.join(dirAbs, 'main.go')) && /net\/http|ListenAndServe/i.test(fs.readFileSync(path.join(dirAbs, 'main.go'), 'utf8')));
        if (hasMainGo && isApi) {
          commands.push({
            id: `${compId}-start`,
            componentId: compId,
            adapterId: 'go',
            label: `${prefix}Start Go Service`,
            stageType: 'start_backend',
            command: 'go',
            args: ['run', '.'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'go',
            runtimeAvailable: goAvail,
            setupInstructions: goTc?.setupHint,
          });
        }

        const status: CapabilitySupportStatus = goAvail ? 'FIRST_CLASS' : 'UNAVAILABLE';
        const component: ApplicationComponent = {
          id: compId,
          name: modMatch ? path.basename(modMatch[1]) : relDir === '.' ? path.basename(dirAbs) : relDir,
          relativePath: relDir,
          kind: isApi ? 'backend_api' : hasMainGo ? 'cli' : 'library',
          adapterId: 'go',
          languages: ['Go'],
          frameworks,
          packageManager: 'go-modules',
          runtime: goTc?.version ?? 'Go (not installed)',
          runtimeAvailable: goAvail,
          supportStatus: status,
          capabilities: {
            build: status,
            test: status,
            lint: status,
            typecheck: status,
            preview: isApi ? (goAvail ? 'PARTIALLY_SUPPORTED' : 'UNAVAILABLE') : 'UNSUPPORTED',
            security: 'PARTIALLY_SUPPORTED',
            deploy: goAvail ? 'PARTIALLY_SUPPORTED' : 'UNAVAILABLE',
          },
          databases,
          entryPoints: hasMainGo ? ['main.go'] : [],
          testFrameworks: ['go test'],
          apiSpecFiles: [],
          graphqlSchemas: [],
          dependsOn: [],
          notes: goAvail ? [] : [goTc?.setupHint ?? 'Install Go to build and test this Go module.'],
        };

        return { adapterId: 'go', component, commands, databases, externalIntegrations: [], entryPoints: component.entryPoints, missingConfigs };
      },
    });

    // 4. Rust (Cargo.toml -> cargo fmt --check, cargo clippy, cargo build, cargo test)
    this.adapters.push({
      id: 'rust',
      name: 'Rust (Cargo / clippy / rustfmt)',
      priority: 1,
      supportedVersions: 'Rust 1.75+',
      requiredToolchains: ['cargo'],
      limitations: ['Requires Rust & Cargo toolchain installed locally on PATH.'],
      detect: (dirAbs) => fs.existsSync(path.join(dirAbs, 'Cargo.toml')),
      inspect: (dirAbs, relDir, toolchains) => {
        const compId = componentIdFor(relDir, 'rust');
        const prefix = relDir === '.' ? '' : `${relDir}: `;
        const cargoTc = toolchains.get('cargo');
        const cargoAvail = Boolean(cargoTc?.available);
        const toml = fs.readFileSync(path.join(dirAbs, 'Cargo.toml'), 'utf8');
        const nameMatch = toml.match(/^\s*name\s*=\s*"([^"]+)"/m);
        const frameworks = ['Rust'];
        const databases: string[] = [];
        if (/\baxum\b/i.test(toml)) frameworks.push('Axum');
        if (/\bactix-web\b/i.test(toml)) frameworks.push('Actix Web');
        if (/\brocket\b/i.test(toml)) frameworks.push('Rocket');
        if (/\bsqlx\b.*postgres|\btokio-postgres\b/i.test(toml)) databases.push('PostgreSQL');
        if (/\brusqlite\b|sqlite/i.test(toml)) databases.push('SQLite');
        if (/\bredis\b/i.test(toml)) databases.push('Redis');

        const missingConfigs: AdapterInspectionResult['missingConfigs'] = [];
        if (!cargoAvail) {
          missingConfigs.push({
            severity: 'High',
            item: 'Rust / Cargo toolchain not installed on this computer',
            recommendation: cargoTc?.setupHint ?? 'Install Rust & Cargo via https://rustup.rs/',
          });
        }

        const commands: DetectedCommand[] = [
          {
            id: `${compId}-fmt`,
            componentId: compId,
            adapterId: 'rust',
            label: `${prefix}Rust Format Check`,
            stageType: 'format',
            command: 'cargo',
            args: ['fmt', '--check'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'cargo',
            runtimeAvailable: cargoAvail,
            setupInstructions: cargoTc?.setupHint,
          },
          {
            id: `${compId}-clippy`,
            componentId: compId,
            adapterId: 'rust',
            label: `${prefix}Rust Lint (Clippy)`,
            stageType: 'lint',
            command: 'cargo',
            args: ['clippy', '--all-targets'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'cargo',
            runtimeAvailable: cargoAvail,
            setupInstructions: cargoTc?.setupHint,
          },
          {
            id: `${compId}-build`,
            componentId: compId,
            adapterId: 'rust',
            label: `${prefix}Cargo Build`,
            stageType: 'build',
            command: 'cargo',
            args: ['build'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'cargo',
            runtimeAvailable: cargoAvail,
            setupInstructions: cargoTc?.setupHint,
          },
          {
            id: `${compId}-test`,
            componentId: compId,
            adapterId: 'rust',
            label: `${prefix}Cargo Test`,
            stageType: 'test',
            command: 'cargo',
            args: ['test'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'cargo',
            runtimeAvailable: cargoAvail,
            setupInstructions: cargoTc?.setupHint,
          },
        ];

        const isWeb = frameworks.some((f) => ['Axum', 'Actix Web', 'Rocket'].includes(f));
        const hasMainRs = fs.existsSync(path.join(dirAbs, 'src', 'main.rs'));
        if (isWeb && hasMainRs) {
          commands.push({
            id: `${compId}-start`,
            componentId: compId,
            adapterId: 'rust',
            label: `${prefix}Start Rust Service`,
            stageType: 'start_backend',
            command: 'cargo',
            args: ['run'],
            cwd: dirAbs,
            requiresApproval: false,
            requiredRuntime: 'cargo',
            runtimeAvailable: cargoAvail,
            setupInstructions: cargoTc?.setupHint,
          });
        }

        const status: CapabilitySupportStatus = cargoAvail ? 'FIRST_CLASS' : 'UNAVAILABLE';
        const component: ApplicationComponent = {
          id: compId,
          name: nameMatch ? nameMatch[1] : relDir === '.' ? path.basename(dirAbs) : relDir,
          relativePath: relDir,
          kind: isWeb ? 'backend_api' : hasMainRs ? 'cli' : 'library',
          adapterId: 'rust',
          languages: ['Rust'],
          frameworks,
          packageManager: 'cargo',
          runtime: cargoTc?.version ?? 'Cargo (not installed)',
          runtimeAvailable: cargoAvail,
          supportStatus: status,
          capabilities: {
            build: status,
            test: status,
            lint: status,
            typecheck: status,
            preview: isWeb ? (cargoAvail ? 'PARTIALLY_SUPPORTED' : 'UNAVAILABLE') : 'UNSUPPORTED',
            security: 'PARTIALLY_SUPPORTED',
            deploy: cargoAvail ? 'PARTIALLY_SUPPORTED' : 'UNAVAILABLE',
          },
          databases,
          entryPoints: hasMainRs ? ['src/main.rs'] : ['src/lib.rs'],
          testFrameworks: ['cargo test'],
          apiSpecFiles: [],
          graphqlSchemas: [],
          dependsOn: [],
          notes: cargoAvail ? [] : [cargoTc?.setupHint ?? 'Install Rust & Cargo to execute build and test stages.'],
        };

        return { adapterId: 'rust', component, commands, databases, externalIntegrations: [], entryPoints: component.entryPoints, missingConfigs };
      },
    });

    // 5. Static Website (index.html without package.json / Cargo.toml / go.mod / pyproject.toml)
    this.adapters.push({
      id: 'static-web',
      name: 'Static HTML / CSS / JS Website',
      priority: 1,
      supportedVersions: 'HTML5 / CSS3 / ES2022',
      requiredToolchains: [],
      limitations: ['Static assets served directly through VibeCI loopback static server; no build step required.'],
      detect: (dirAbs) =>
        fs.existsSync(path.join(dirAbs, 'index.html')) &&
        !fs.existsSync(path.join(dirAbs, 'package.json')) &&
        !fs.existsSync(path.join(dirAbs, 'pyproject.toml')) &&
        !fs.existsSync(path.join(dirAbs, 'go.mod')) &&
        !fs.existsSync(path.join(dirAbs, 'Cargo.toml')),
      inspect: (dirAbs, relDir) => {
        const compId = componentIdFor(relDir, 'static');
        const component: ApplicationComponent = {
          id: compId,
          name: relDir === '.' ? path.basename(dirAbs) : relDir,
          relativePath: relDir,
          kind: 'static',
          adapterId: 'static-web',
          languages: ['HTML', 'CSS', 'JavaScript'],
          frameworks: ['Static HTML'],
          packageManager: null,
          runtime: 'VibeCI Built-in Loopback Static Server',
          runtimeAvailable: true,
          supportStatus: 'FIRST_CLASS',
          capabilities: {
            build: 'FIRST_CLASS',
            test: 'DETECTED_ONLY',
            lint: 'DETECTED_ONLY',
            typecheck: 'UNSUPPORTED',
            preview: 'FIRST_CLASS',
            security: 'FIRST_CLASS',
            deploy: 'FIRST_CLASS',
          },
          databases: [],
          entryPoints: ['index.html'],
          testFrameworks: [],
          apiSpecFiles: [],
          graphqlSchemas: [],
          dependsOn: [],
          notes: ['Static website served directly from isolated preview workspace.'],
        };
        const commands: DetectedCommand[] = [
          {
            id: `${compId}-static-preview`,
            componentId: compId,
            adapterId: 'static-web',
            label: `${relDir === '.' ? '' : `${relDir}: `}Serve Static Files`,
            stageType: 'start_static',
            command: 'node',
            args: [],
            cwd: dirAbs,
            requiresApproval: false,
            runtimeAvailable: true,
          },
        ];
        return { adapterId: 'static-web', component, commands, databases: [], externalIntegrations: [], entryPoints: ['index.html'], missingConfigs: [] };
      },
    });

    // 6. Priority 2 Ecosystems (Honestly tagged DETECTED_ONLY — never pretended to be fully implemented!)
    const registerDetectedOnly = (cfg: {
      id: string;
      name: string;
      manifestFiles: string[];
      language: string;
      framework: string;
      pm: string;
      requiredToolchain: string;
    }) => {
      this.adapters.push({
        id: cfg.id,
        name: cfg.name,
        priority: 2,
        supportedVersions: 'Detection & static inspection only (Phase 2 adapter)',
        requiredToolchains: [cfg.requiredToolchain],
        limitations: [`${cfg.name} is currently DETECTED_ONLY; full build/preview/deploy automation is planned for Priority 2.`],
        detect: (dirAbs) => cfg.manifestFiles.some((f) => fs.existsSync(path.join(dirAbs, f))),
        inspect: (dirAbs, relDir, toolchains) => {
          const compId = componentIdFor(relDir, cfg.id);
          const tc = toolchains.get(cfg.requiredToolchain);
          const component: ApplicationComponent = {
            id: compId,
            name: relDir === '.' ? path.basename(dirAbs) : relDir,
            relativePath: relDir,
            kind: cfg.id === 'flutter-dart' ? 'frontend' : 'backend_api',
            adapterId: cfg.id,
            languages: [cfg.language],
            frameworks: [cfg.framework],
            packageManager: cfg.pm,
            runtime: tc?.version ?? `${cfg.requiredToolchain} (not installed)`,
            runtimeAvailable: Boolean(tc?.available),
            supportStatus: 'DETECTED_ONLY',
            capabilities: {
              build: 'DETECTED_ONLY',
              test: 'DETECTED_ONLY',
              lint: 'DETECTED_ONLY',
              typecheck: 'DETECTED_ONLY',
              preview: 'UNSUPPORTED',
              security: 'PARTIALLY_SUPPORTED',
              deploy: 'UNSUPPORTED',
            },
            databases: [],
            entryPoints: cfg.manifestFiles.filter((f) => fs.existsSync(path.join(dirAbs, f))),
            testFrameworks: [],
            apiSpecFiles: [],
            graphqlSchemas: [],
            dependsOn: [],
            notes: [`${cfg.name} is DETECTED_ONLY in this release (manifest detected; execution adapter not yet verified).`],
          };
          return {
            adapterId: cfg.id,
            component,
            commands: [],
            databases: [],
            externalIntegrations: [],
            entryPoints: component.entryPoints,
            missingConfigs: [],
          };
        },
      });
    };

    registerDetectedOnly({ id: 'java-maven', name: 'Java / Maven', manifestFiles: ['pom.xml'], language: 'Java', framework: 'Maven / Java', pm: 'maven', requiredToolchain: 'mvn' });
    registerDetectedOnly({ id: 'java-gradle', name: 'Java / Gradle', manifestFiles: ['build.gradle', 'build.gradle.kts'], language: 'Java', framework: 'Gradle / Java', pm: 'gradle', requiredToolchain: 'gradle' });
    registerDetectedOnly({ id: 'php-composer', name: 'PHP / Composer', manifestFiles: ['composer.json'], language: 'PHP', framework: 'PHP / Composer', pm: 'composer', requiredToolchain: 'composer' });
    registerDetectedOnly({ id: 'ruby-bundler', name: 'Ruby / Bundler', manifestFiles: ['Gemfile'], language: 'Ruby', framework: 'Ruby / Bundler', pm: 'bundler', requiredToolchain: 'ruby' });
    registerDetectedOnly({ id: 'elixir-mix', name: 'Elixir / Mix', manifestFiles: ['mix.exs'], language: 'Elixir', framework: 'Elixir / Mix', pm: 'mix', requiredToolchain: 'mix' });
    registerDetectedOnly({ id: 'flutter-dart', name: 'Flutter / Dart', manifestFiles: ['pubspec.yaml'], language: 'Dart', framework: 'Flutter', pm: 'pub', requiredToolchain: 'flutter' });

    // C# / .NET uses *.csproj / *.sln
    this.adapters.push({
      id: 'dotnet',
      name: 'C# / .NET',
      priority: 2,
      supportedVersions: 'Detection & static inspection only (Phase 2 adapter)',
      requiredToolchains: ['dotnet'],
      limitations: ['C# / .NET is currently DETECTED_ONLY; full execution adapter is planned for Priority 2.'],
      detect: (dirAbs) => {
        try {
          return fs.readdirSync(dirAbs).some((f) => f.endsWith('.csproj') || f.endsWith('.sln'));
        } catch {
          return false;
        }
      },
      inspect: (dirAbs, relDir, toolchains) => {
        const compId = componentIdFor(relDir, 'dotnet');
        const tc = toolchains.get('dotnet');
        const component: ApplicationComponent = {
          id: compId,
          name: relDir === '.' ? path.basename(dirAbs) : relDir,
          relativePath: relDir,
          kind: 'backend_api',
          adapterId: 'dotnet',
          languages: ['C#'],
          frameworks: ['.NET'],
          packageManager: 'nuget',
          runtime: tc?.version ?? 'dotnet (not installed)',
          runtimeAvailable: Boolean(tc?.available),
          supportStatus: 'DETECTED_ONLY',
          capabilities: {
            build: 'DETECTED_ONLY',
            test: 'DETECTED_ONLY',
            lint: 'DETECTED_ONLY',
            typecheck: 'DETECTED_ONLY',
            preview: 'UNSUPPORTED',
            security: 'PARTIALLY_SUPPORTED',
            deploy: 'UNSUPPORTED',
          },
          databases: [],
          entryPoints: [],
          testFrameworks: [],
          apiSpecFiles: [],
          graphqlSchemas: [],
          dependsOn: [],
          notes: ['C# / .NET is DETECTED_ONLY in this release.'],
        };
        return { adapterId: 'dotnet', component, commands: [], databases: [], externalIntegrations: [], entryPoints: [], missingConfigs: [] };
      },
    });
  }
}
