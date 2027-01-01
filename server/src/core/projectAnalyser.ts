import fs from 'node:fs';
import path from 'node:path';
import type {
  DetectedCommand,
  FrameworkSupportEntry,
  MonorepoApp,
  ProjectAnalysis,
  Severity,
} from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  'coverage',
  '.vibeci',
]);

const FIRST_CLASS_FRAMEWORKS = new Set(['Node.js', 'React', 'Vite', 'Next.js', 'Express']);

export class ProjectAnalyser {
  constructor(private readonly security: SecurityEngine) {}

  /**
   * 100% read-only static analysis.
   * Explicitly distinguishes first-class supported Node.js/TypeScript/React/Vite/Next.js/Express/SQLite stacks
   * from detected-only ecosystems so VibeCI never falsely claims full support for unverified adapters.
   */
  public analyse(
    projectRoot: string,
    opts?: { frontendSubdir?: string | null; backendSubdir?: string | null; dockerAvailable?: boolean }
  ): ProjectAnalysis {
    const root = this.security.resolveSafeProjectPath(projectRoot, '.');
    const frameworks = new Set<string>();
    const languages = new Set<string>();
    const databases = new Set<string>();
    const packageManagers = new Set<string>();
    const existingCiConfigs: string[] = [];
    const entryPoints: string[] = [];
    const apiRoutes: Array<{ method: string; path: string; file: string }> = [];
    const migrations: string[] = [];
    const envReferences = new Set<string>();
    const envFilesPresent: string[] = [];
    const monorepoApps: MonorepoApp[] = [];
    const detectedCommands: DetectedCommand[] = [];
    const missingConfigurations: Array<{ severity: Severity; item: string; recommendation: string }> = [];

    let hasDocker = false;
    let hasDockerCompose = false;
    let fileCount = 0;

    const inspectPackageJson = (pkgPath: string, relDir: string) => {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const deps: Record<string, string> = {
          ...(pkg.dependencies ?? {}),
          ...(pkg.devDependencies ?? {}),
        };
        const dirAbs = path.dirname(pkgPath);
        const prefix = relDir === '.' ? '' : `${relDir}: `;
        languages.add('JavaScript');
        if (deps.typescript || fs.existsSync(path.join(dirAbs, 'tsconfig.json'))) {
          languages.add('TypeScript');
        }
        frameworks.add('Node.js');

        const localFrameworks: string[] = [];
        const matchDep = (name: string, label: string, isDb = false) => {
          if (deps[name]) {
            if (isDb) databases.add(label);
            else {
              frameworks.add(label);
              localFrameworks.push(label);
            }
          }
        };

        matchDep('react', 'React');
        matchDep('next', 'Next.js');
        matchDep('vite', 'Vite');
        matchDep('express', 'Express');
        matchDep('vue', 'Vue');
        matchDep('@angular/core', 'Angular');
        matchDep('svelte', 'Svelte');
        matchDep('@nestjs/core', 'NestJS');
        matchDep('fastify', 'Fastify');
        matchDep('pg', 'PostgreSQL', true);
        matchDep('mysql2', 'MySQL', true);
        matchDep('mysql', 'MySQL', true);
        matchDep('mongodb', 'MongoDB', true);
        matchDep('mongoose', 'MongoDB', true);
        matchDep('sqlite3', 'SQLite', true);
        matchDep('better-sqlite3', 'SQLite', true);
        matchDep('redis', 'Redis', true);
        matchDep('ioredis', 'Redis', true);

        const pm = fs.existsSync(path.join(dirAbs, 'pnpm-lock.yaml'))
          ? 'pnpm'
          : fs.existsSync(path.join(dirAbs, 'yarn.lock'))
          ? 'yarn'
          : 'npm';
        packageManagers.add(pm);

        if (Object.keys(deps).length > 0 && !fs.existsSync(path.join(dirAbs, 'node_modules'))) {
          detectedCommands.push({
            id: `install-${relDir}`,
            label: `${prefix}Install Dependencies`,
            stageType: 'install',
            command: pm,
            args: ['install'],
            cwd: dirAbs,
            requiresApproval: true,
          });
        }

        const scripts: Record<string, string> = pkg.scripts ?? {};
        if (scripts.lint) {
          detectedCommands.push({
            id: `lint-${relDir}`,
            label: `${prefix}Lint`,
            stageType: 'lint',
            command: pm,
            args: ['run', 'lint'],
            cwd: dirAbs,
            requiresApproval: false,
          });
        }
        if (scripts.typecheck) {
          detectedCommands.push({
            id: `typecheck-${relDir}`,
            label: `${prefix}Type Check`,
            stageType: 'typecheck',
            command: pm,
            args: ['run', 'typecheck'],
            cwd: dirAbs,
            requiresApproval: false,
          });
        }
        if (scripts.build) {
          detectedCommands.push({
            id: `build-${relDir}`,
            label: `${prefix}Build`,
            stageType: 'build',
            command: pm,
            args: ['run', 'build'],
            cwd: dirAbs,
            requiresApproval: false,
          });
        }
        if (scripts.test && !scripts.test.includes('no test specified')) {
          detectedCommands.push({
            id: `test-${relDir}`,
            label: `${prefix}Test Suite`,
            stageType: 'test',
            command: pm,
            args: ['test'],
            cwd: dirAbs,
            requiresApproval: false,
          });
        }

        const isFrontend = localFrameworks.some((f) => ['React', 'Next.js', 'Vue', 'Angular', 'Svelte', 'Vite'].includes(f));
        const isExplicitBackend = localFrameworks.some((f) => ['Express', 'NestJS', 'Fastify', 'Koa', 'Hono'].includes(f));
        const isBackend = isExplicitBackend || Boolean(pkg.main) || (!isFrontend && Boolean(scripts.start));

        if (scripts.start) {
          detectedCommands.push({
            id: `start-${relDir}`,
            label: `${prefix}Start App`,
            stageType: isFrontend && !isExplicitBackend && !pkg.main ? 'start_frontend' : 'start_backend',
            command: pm,
            args: ['run', 'start'],
            cwd: dirAbs,
            requiresApproval: false,
          });
        } else if (scripts.dev && isFrontend) {
          detectedCommands.push({
            id: `dev-${relDir}`,
            label: `${prefix}Start Dev Frontend`,
            stageType: 'start_frontend',
            command: pm,
            args: ['run', 'dev'],
            cwd: dirAbs,
            requiresApproval: false,
          });
        }

        if (pkg.main) {
          entryPoints.push(path.join(relDir === '.' ? '' : relDir, pkg.main).replace(/\\/g, '/'));
        }

        if (relDir !== '.') {
          monorepoApps.push({
            name: pkg.name ?? path.basename(dirAbs),
            relativePath: relDir,
            role: isFrontend && isBackend ? 'fullstack' : isFrontend ? 'frontend' : isBackend ? 'backend' : 'library',
            frameworks: localFrameworks.length ? localFrameworks : ['Node.js'],
          });
        }
      } catch {
        missingConfigurations.push({
          severity: 'High',
          item: `Malformed ${relDir}/package.json`,
          recommendation: 'Fix JSON syntax errors in package.json so VibeCI can detect scripts and dependencies.',
        });
      }
    };

    const walk = (dir: string, depth: number) => {
      if (depth > 5 || fileCount > 1500) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (fileCount > 1500) break;
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink()) continue;

        const rel = path.relative(root, full).replace(/\\/g, '/');

        if (stat.isDirectory()) {
          if (rel === '.github/workflows') {
            try {
              for (const wf of fs.readdirSync(full)) existingCiConfigs.push(`.github/workflows/${wf}`);
            } catch {
              // ignore
            }
          }
          walk(full, depth + 1);
          continue;
        }

        fileCount++;
        if (entry.name === 'package.json' && depth <= 2) {
          const relDir = path.relative(root, dir).replace(/\\/g, '/') || '.';
          inspectPackageJson(full, relDir);
        } else if (entry.name === 'Cargo.toml' && depth <= 2) {
          languages.add('Rust');
          frameworks.add('Rust');
          packageManagers.add('cargo');
        } else if ((entry.name === 'requirements.txt' || entry.name === 'pyproject.toml') && depth <= 2) {
          languages.add('Python');
          packageManagers.add('pip');
          const content = fs.readFileSync(full, 'utf8').toLowerCase();
          if (content.includes('fastapi')) frameworks.add('FastAPI');
          if (content.includes('django')) frameworks.add('Django');
          if (content.includes('flask')) frameworks.add('Flask');
        } else if (entry.name === 'go.mod' && depth <= 2) {
          languages.add('Go');
          frameworks.add('Go');
        } else if (entry.name === 'Dockerfile' || entry.name.startsWith('Dockerfile.')) {
          hasDocker = true;
        } else if (/^docker-compose.*\.ya?ml$/i.test(entry.name) || entry.name === 'compose.yaml') {
          hasDockerCompose = true;
        } else if (entry.name === '.gitlab-ci.yml' || entry.name === 'Jenkinsfile') {
          existingCiConfigs.push(rel);
        } else if (entry.name.startsWith('.env')) {
          envFilesPresent.push(rel);
        } else if (/migration/i.test(rel) && /\.(sql|js|ts|py)$/i.test(entry.name)) {
          migrations.push(rel);
        }

        if (stat.size < 180_000 && /\.(ts|tsx|js|jsx|mjs|cjs|sql)$/i.test(entry.name)) {
          try {
            const content = fs.readFileSync(full, 'utf8');
            if (/node:sqlite|sqlite3|better-sqlite3|\.sqlite\b/i.test(content)) databases.add('SQLite');
            if (/postgresql:\/\/|postgres:\/\//i.test(content)) databases.add('PostgreSQL');
            if (/mongodb(\+srv)?:\/\//i.test(content)) databases.add('MongoDB');
            if (/redis:\/\//i.test(content)) databases.add('Redis');

            const routeRegex = /\b(?:app|router|server)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/gi;
            let rm: RegExpExecArray | null;
            while ((rm = routeRegex.exec(content)) !== null) {
              if (apiRoutes.length < 60) apiRoutes.push({ method: rm[1].toUpperCase(), path: rm[2], file: rel });
            }
            const rawHttpRegex = /pathname\s*===?\s*['"`](\/[^'"`]+)['"`]|url\s*===?\s*['"`](\/[^'"`]+)['"`]/g;
            while ((rm = rawHttpRegex.exec(content)) !== null) {
              const p = rm[1] || rm[2];
              if (p && apiRoutes.length < 60 && !apiRoutes.some((r) => r.path === p && r.file === rel)) {
                apiRoutes.push({ method: 'HTTP', path: p, file: rel });
              }
            }

            const envRegex = /process\.env\.([A-Z][A-Z0-9_]{1,40})/g;
            let em: RegExpExecArray | null;
            while ((em = envRegex.exec(content)) !== null) {
              if (em[1]) envReferences.add(em[1]);
            }

            if (/(?:^|\/)(index|main|server|app)\.(ts|js|mjs|tsx|jsx)$/i.test(rel) && !entryPoints.includes(rel)) {
              entryPoints.push(rel);
            }
          } catch {
            // ignore
          }
        }
      }
    };

    walk(root, 0);

    if (opts?.frontendSubdir) {
      const fPkg = path.join(this.security.resolveSafeProjectPath(root, opts.frontendSubdir), 'package.json');
      if (fs.existsSync(fPkg) && !monorepoApps.some((a) => a.relativePath === opts.frontendSubdir)) {
        inspectPackageJson(fPkg, opts.frontendSubdir);
      }
    }
    if (opts?.backendSubdir) {
      const bPkg = path.join(this.security.resolveSafeProjectPath(root, opts.backendSubdir), 'package.json');
      if (fs.existsSync(bPkg) && !monorepoApps.some((a) => a.relativePath === opts.backendSubdir)) {
        inspectPackageJson(bPkg, opts.backendSubdir);
      }
    }

    if (!detectedCommands.some((c) => c.stageType === 'test')) {
      missingConfigurations.push({
        severity: 'Medium',
        item: 'Automated test script not detected',
        recommendation: 'Add a "test" script in package.json so VibeCI can verify regressions before deployment.',
      });
    }
    if (envReferences.size > 0 && !envFilesPresent.includes('.env.example')) {
      missingConfigurations.push({
        severity: 'Low',
        item: 'Missing .env.example template',
        recommendation: `Document required environment variables (${Array.from(envReferences).slice(0, 5).join(', ')}) in .env.example without secrets.`,
      });
    }
    if (!fs.existsSync(path.join(root, '.gitignore'))) {
      missingConfigurations.push({
        severity: 'Medium',
        item: 'Missing .gitignore file',
        recommendation: 'Create a .gitignore excluding .env, node_modules, and build artifacts to prevent secret leaks.',
      });
    }

    const fwList = Array.from(frameworks);
    const dbList = Array.from(databases);
    const langList = Array.from(languages);

    const frameworkSupport: FrameworkSupportEntry[] = fwList.map((name) => {
      const firstClass = FIRST_CLASS_FRAMEWORKS.has(name);
      return {
        name,
        supportLevel: firstClass ? 'first_class' : 'detected_only',
        detected: true,
        analyzed: true,
        note: firstClass
          ? 'First-class supported in VibeCI (build, test, live preview, local deployment).'
          : 'Detected via manifest only — build/preview/deploy adapter is not yet first-class verified.',
      };
    });

    const databaseIsolationSupport = dbList.map((database) => {
      if (database === 'SQLite') {
        return {
          database,
          strategy: 'isolated_sqlite_file' as const,
          ready: true,
          note: 'Automatic isolated temporary SQLite database per preview session (cleaned up on stop).',
        };
      }
      return {
        database,
        strategy: opts?.dockerAvailable ? ('docker_optional' as const) : ('external_test_db_required' as const),
        ready: false,
        note: opts?.dockerAvailable
          ? `External ${database} detected. Configure a dedicated test database or Docker test container before DB preview tests.`
          : `External ${database} detected and Docker is unavailable. Configure a dedicated test ${database} URL explicitly; VibeCI will never substitute SQLite or touch production.`,
      };
    });

    const primaryStackSupported = fwList.some((f) => FIRST_CLASS_FRAMEWORKS.has(f));

    const architectureSummary = [
      `Detected ${langList.length ? langList.join(', ') : 'unknown language'} project`,
      fwList.length ? `using ${fwList.join(', ')}` : 'with no recognized manifest',
      dbList.length ? `and ${dbList.join(', ')} data layer` : '(no database detected)',
      `across ${fileCount} files.`,
      primaryStackSupported
        ? 'Primary Node.js/TypeScript stack has first-class VibeCI support.'
        : 'Note: non-Node stack detected — only static analysis is verified in this release.',
    ].join(' ');

    return {
      analyzedAt: new Date().toISOString(),
      frameworks: fwList,
      frameworkSupport,
      primaryStackSupported,
      languages: langList,
      databases: dbList,
      databaseIsolationSupport,
      packageManagers: Array.from(packageManagers),
      hasDocker,
      hasDockerCompose,
      existingCiConfigs,
      entryPoints: entryPoints.slice(0, 15),
      apiRoutes,
      migrations,
      envReferences: Array.from(envReferences).sort(),
      envFilesPresent,
      monorepoApps,
      detectedCommands,
      missingConfigurations,
      architectureSummary,
      fileCount,
    };
  }
}
