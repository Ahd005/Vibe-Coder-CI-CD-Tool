import fs from 'node:fs';
import path from 'node:path';
import type { DetectedCommand, MonorepoApp, ProjectAnalysis, Severity } from '../types.js';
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

export class ProjectAnalyser {
  constructor(private readonly security: SecurityEngine) {}

  /**
   * 100% read-only static analysis of project architecture, frameworks, databases,
   * routes, migrations, env vars, scripts, and missing configurations.
   */
  public analyse(projectRoot: string, opts?: { frontendSubdir?: string | null; backendSubdir?: string | null }): ProjectAnalysis {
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
        matchDep('vue', 'Vue');
        matchDep('@angular/core', 'Angular');
        matchDep('svelte', 'Svelte');
        matchDep('vite', 'Vite');
        matchDep('express', 'Express');
        matchDep('@nestjs/core', 'NestJS');
        matchDep('fastify', 'Fastify');
        matchDep('koa', 'Koa');
        matchDep('hono', 'Hono');
        matchDep('pg', 'PostgreSQL', true);
        matchDep('mysql2', 'MySQL', true);
        matchDep('mysql', 'MySQL', true);
        matchDep('mongodb', 'MongoDB', true);
        matchDep('mongoose', 'MongoDB', true);
        matchDep('sqlite3', 'SQLite', true);
        matchDep('better-sqlite3', 'SQLite', true);
        matchDep('redis', 'Redis', true);
        matchDep('ioredis', 'Redis', true);
        matchDep('prisma', 'Prisma', true);

        if (fs.existsSync(path.join(dirAbs, 'pnpm-lock.yaml'))) packageManagers.add('pnpm');
        else if (fs.existsSync(path.join(dirAbs, 'yarn.lock'))) packageManagers.add('yarn');
        else packageManagers.add('npm');

        const pm = fs.existsSync(path.join(dirAbs, 'pnpm-lock.yaml'))
          ? 'pnpm'
          : fs.existsSync(path.join(dirAbs, 'yarn.lock'))
          ? 'yarn'
          : 'npm';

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
        const isBackend =
          localFrameworks.some((f) => ['Express', 'NestJS', 'Fastify', 'Koa', 'Hono'].includes(f)) ||
          Boolean(pkg.main) ||
          Boolean(scripts.start);

        if (scripts.start) {
          detectedCommands.push({
            id: `start-${relDir}`,
            label: `${prefix}Start App`,
            stageType: isFrontend && !isBackend ? 'start_frontend' : 'start_backend',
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
        // invalid package.json handled via missingConfigurations
        missingConfigurations.push({
          severity: 'High',
          item: `Malformed ${relDir}/package.json`,
          recommendation: 'Fix JSON syntax errors in package.json so VibeCI can detect scripts and dependencies.',
        });
      }
    };

    // Walk directory tree (read-only, bounded depth/count, never follows symlinks)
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
              for (const wf of fs.readdirSync(full)) {
                existingCiConfigs.push(`.github/workflows/${wf}`);
              }
            } catch {
              // ignore
            }
          }
          walk(full, depth + 1);
          continue;
        }

        fileCount++;
        const lower = entry.name.toLowerCase();

        if (entry.name === 'package.json' && depth <= 2) {
          const relDir = path.relative(root, dir).replace(/\\/g, '/') || '.';
          inspectPackageJson(full, relDir);
        } else if (entry.name === 'Cargo.toml' && depth <= 2) {
          languages.add('Rust');
          packageManagers.add('cargo');
          const content = fs.readFileSync(full, 'utf8');
          if (/axum/i.test(content)) frameworks.add('Axum');
          if (/actix-web/i.test(content)) frameworks.add('Actix Web');
          if (/sqlx/i.test(content)) databases.add('SQL (SQLx)');
          detectedCommands.push(
            {
              id: `cargo-build-${rel}`,
              label: 'Cargo Build',
              stageType: 'build',
              command: 'cargo',
              args: ['build'],
              cwd: dir,
              requiresApproval: false,
            },
            {
              id: `cargo-test-${rel}`,
              label: 'Cargo Test',
              stageType: 'test',
              command: 'cargo',
              args: ['test'],
              cwd: dir,
              requiresApproval: false,
            }
          );
        } else if ((entry.name === 'requirements.txt' || entry.name === 'pyproject.toml') && depth <= 2) {
          languages.add('Python');
          packageManagers.add('pip');
          const content = fs.readFileSync(full, 'utf8').toLowerCase();
          if (content.includes('fastapi')) frameworks.add('FastAPI');
          if (content.includes('django')) frameworks.add('Django');
          if (content.includes('flask')) frameworks.add('Flask');
          if (content.includes('psycopg')) databases.add('PostgreSQL');
          if (content.includes('pymongo')) databases.add('MongoDB');
          if (content.includes('redis')) databases.add('Redis');
        } else if (entry.name === 'go.mod' && depth <= 2) {
          languages.add('Go');
          packageManagers.add('go');
          frameworks.add('Go');
        } else if (entry.name === 'composer.json' && depth <= 2) {
          languages.add('PHP');
          const content = fs.readFileSync(full, 'utf8').toLowerCase();
          if (content.includes('laravel')) frameworks.add('Laravel');
        } else if ((entry.name === 'pom.xml' || entry.name === 'build.gradle') && depth <= 2) {
          languages.add('Java');
          const content = fs.readFileSync(full, 'utf8').toLowerCase();
          if (content.includes('spring-boot')) frameworks.add('Spring Boot');
        } else if (entry.name === 'Dockerfile' || entry.name.startsWith('Dockerfile.')) {
          hasDocker = true;
          frameworks.add('Docker');
        } else if (/^docker-compose.*\.ya?ml$/i.test(entry.name) || entry.name === 'compose.yaml') {
          hasDockerCompose = true;
          frameworks.add('Docker Compose');
        } else if (entry.name === '.gitlab-ci.yml' || entry.name === 'Jenkinsfile') {
          existingCiConfigs.push(rel);
        } else if (entry.name.startsWith('.env')) {
          envFilesPresent.push(rel);
        } else if (/migration/i.test(rel) && /\.(sql|js|ts|py)$/i.test(entry.name)) {
          migrations.push(rel);
        }

        // Inspect source files for API routes, SQLite/DB usage, and env references (read-only, capped size)
        if (stat.size < 180_000 && /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|sql)$/i.test(entry.name)) {
          try {
            const content = fs.readFileSync(full, 'utf8');

            // Detect node:sqlite or SQLite usage
            if (/node:sqlite|sqlite3|better-sqlite3|\.sqlite\b/i.test(content)) {
              databases.add('SQLite');
            }
            if (/postgresql:\/\/|postgres:\/\//i.test(content)) databases.add('PostgreSQL');
            if (/mongodb(\+srv)?:\/\//i.test(content)) databases.add('MongoDB');
            if (/redis:\/\//i.test(content)) databases.add('Redis');

            // Extract Express / HTTP / FastAPI route definitions
            const routeRegex = /\b(?:app|router|server)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/gi;
            let rm: RegExpExecArray | null;
            while ((rm = routeRegex.exec(content)) !== null) {
              if (apiRoutes.length < 60) {
                apiRoutes.push({ method: rm[1].toUpperCase(), path: rm[2], file: rel });
              }
            }
            // Also detect raw Node http.createServer URL path checks like url === '/api/health'
            const rawHttpRegex = /pathname\s*===?\s*['"`](\/[^'"`]+)['"`]|url\s*===?\s*['"`](\/[^'"`]+)['"`]/g;
            while ((rm = rawHttpRegex.exec(content)) !== null) {
              const p = rm[1] || rm[2];
              if (p && apiRoutes.length < 60 && !apiRoutes.some((r) => r.path === p && r.file === rel)) {
                apiRoutes.push({ method: 'HTTP', path: p, file: rel });
              }
            }

            // Env references (never values!)
            const envRegex = /process\.env\.([A-Z][A-Z0-9_]{1,40})|os\.environ\.get\(\s*['"]([A-Z][A-Z0-9_]+)['"]|env::var\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g;
            let em: RegExpExecArray | null;
            while ((em = envRegex.exec(content)) !== null) {
              const v = em[1] || em[2] || em[3];
              if (v) envReferences.add(v);
            }

            if (/(?:^|\/)(index|main|server|app)\.(ts|js|mjs|py|rs|go)$/i.test(rel) && !entryPoints.includes(rel)) {
              entryPoints.push(rel);
            }
          } catch {
            // ignore
          }
        }
      }
    };

    walk(root, 0);

    // Optional explicit monorepo links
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

    // Missing config recommendations
    if (!detectedCommands.some((c) => c.stageType === 'test')) {
      missingConfigurations.push({
        severity: 'Medium',
        item: 'Automated test script not detected',
        recommendation: 'Add a "test" script in package.json (or pytest/cargo test) so VibeCI can verify regressions before deployment.',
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

    const architectureSummary = [
      `Detected ${langList.length ? langList.join(', ') : 'unknown language'} project`,
      fwList.length ? `using ${fwList.join(', ')}` : 'with no major web framework manifest',
      dbList.length ? `and ${dbList.join(', ')} data layer` : '(no database dependency detected)',
      `across ${fileCount} source/config files.`,
      monorepoApps.length > 0 ? `Monorepo sub-apps: ${monorepoApps.map((a) => `${a.name} (${a.role})`).join(', ')}.` : '',
    ]
      .filter(Boolean)
      .join(' ');

    return {
      analyzedAt: new Date().toISOString(),
      frameworks: fwList,
      languages: langList,
      databases: dbList,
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
