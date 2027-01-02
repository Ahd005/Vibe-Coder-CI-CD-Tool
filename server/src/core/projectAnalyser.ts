import fs from 'node:fs';
import path from 'node:path';
import type {
  ApplicationArchitecture,
  ApplicationComponent,
  ApplicationProfile,
  BusinessDomain,
  DatabaseEngineType,
  DetectedCommand,
  DomainPackId,
  FrameworkSupportEntry,
  MonorepoApp,
  ProjectAnalysis,
  Severity,
  TopologyEdge,
} from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import { AdapterRegistry } from './adapterRegistry.js';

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

const FIRST_CLASS_FRAMEWORKS = new Set([
  'Node.js',
  'React',
  'Vite',
  'Next.js',
  'Vue',
  'Angular',
  'Svelte',
  'Express',
  'NestJS',
  'Fastify',
  'Static HTML',
  'Python',
  'FastAPI',
  'Django',
  'Flask',
  'Go',
  'Rust',
]);

const DOMAIN_SIGNALS: Array<{ domain: BusinessDomain; pack: DomainPackId | null; keywords: RegExp }> = [
  { domain: 'ecommerce', pack: 'ecommerce', keywords: /\b(cart|checkout|storefront|product_id|orders|sku|payment_intent|catalog)\b/gi },
  { domain: 'crm', pack: 'crm', keywords: /\b(lead|leads|pipeline_stage|contact_id|deal|deals|account_manager|crm)\b/gi },
  { domain: 'booking', pack: 'booking', keywords: /\b(reservation|appointment|time_slot|availability|booking|bookings|check_in)\b/gi },
  { domain: 'education', pack: 'education', keywords: /\b(course|courses|enrollment|student|students|curriculum|gradebook|assessment|classroom)\b/gi },
  { domain: 'inventory', pack: 'inventory', keywords: /\b(warehouse|stock_level|stock_movement|reorder_point|inventory|sku_stock|shipment)\b/gi },
  { domain: 'erp', pack: 'erp', keywords: /\b(purchase_order|ledger|journal_entry|department|payroll|invoice_posting|erp)\b/gi },
  { domain: 'saas', pack: 'saas', keywords: /\b(tenant_id|organization|workspace_id|subscription|billing_plan|rbac|seat_limit)\b/gi },
  { domain: 'healthcare', pack: null, keywords: /\b(patient|prescription|ehr|clinic|diagnosis_code|triage)\b/gi },
  { domain: 'finance', pack: null, keywords: /\b(portfolio|transaction_ledger|kyc|wire_transfer|iban|interest_rate)\b/gi },
  { domain: 'logistics', pack: null, keywords: /\b(waybill|tracking_number|fleet|dispatch|manifest|freight)\b/gi },
];

function normalizeDbEngine(label: string): { engine: DatabaseEngineType; envVarHint: string } {
  const l = label.toLowerCase();
  if (l.includes('sqlite')) return { engine: 'sqlite', envVarHint: 'DATABASE_URL' };
  if (l.includes('postgres')) return { engine: 'postgresql', envVarHint: 'DATABASE_URL' };
  if (l.includes('mariadb')) return { engine: 'mariadb', envVarHint: 'MYSQL_URL' };
  if (l.includes('mysql')) return { engine: 'mysql', envVarHint: 'MYSQL_URL' };
  if (l.includes('mongo')) return { engine: 'mongodb', envVarHint: 'MONGODB_URI' };
  if (l.includes('redis')) return { engine: 'redis', envVarHint: 'REDIS_URL' };
  if (l.includes('sql server') || l.includes('mssql')) return { engine: 'mssql', envVarHint: 'MSSQL_URL' };
  return { engine: 'unsupported', envVarHint: 'DATABASE_URL' };
}

export class ProjectAnalyser {
  public readonly adapters: AdapterRegistry;

  constructor(private readonly security: SecurityEngine, adapters?: AdapterRegistry) {
    this.adapters = adapters ?? new AdapterRegistry();
  }

  /**
   * 100% read-only static discovery & ApplicationProfile builder.
   * Separates Business Domain, Application Architecture, and Technology Stack independently,
   * delegates manifest inspection to AdapterRegistry, and builds a multi-component topology graph.
   */
  public analyse(
    projectRoot: string,
    opts?: {
      frontendSubdir?: string | null;
      backendSubdir?: string | null;
      dockerAvailable?: boolean;
      toolchainOverrides?: Record<string, boolean>;
    }
  ): ProjectAnalysis {
    const root = this.security.resolveSafeProjectPath(projectRoot, '.');
    const frameworks = new Set<string>();
    const languages = new Set<string>();
    const databases = new Set<string>();
    const packageManagers = new Set<string>();
    const buildTools = new Set<string>();
    const externalIntegrations = new Set<string>();
    const testFrameworks = new Set<string>();
    const existingCiConfigs: string[] = [];
    const deploymentConfigs: string[] = [];
    const entryPoints: string[] = [];
    const apiRoutes: Array<{ method: string; path: string; file: string }> = [];
    const openApiFiles: string[] = [];
    const graphqlFiles: string[] = [];
    const migrations: string[] = [];
    const envReferences = new Set<string>();
    const envFilesPresent: string[] = [];
    const monorepoApps: MonorepoApp[] = [];
    const detectedCommands: DetectedCommand[] = [];
    const components: ApplicationComponent[] = [];
    const missingConfigurations: Array<{ severity: Severity; item: string; recommendation: string }> = [];
    const dbToComponents = new Map<string, Set<string>>();

    const domainScores = new Map<BusinessDomain, { score: number; evidence: Set<string>; pack: DomainPackId | null }>();
    let hasDocker = false;
    let hasDockerCompose = false;
    let fileCount = 0;

    const inspectedDirs = new Set<string>();
    const inspectComponentDir = (dirAbs: string, relDir: string) => {
      const key = path.resolve(dirAbs).toLowerCase();
      if (inspectedDirs.has(key)) return;
      inspectedDirs.add(key);

      const results = this.adapters.inspectDirectory(dirAbs, relDir, opts?.toolchainOverrides);
      for (const r of results) {
        components.push(r.component);
        for (const l of r.component.languages) languages.add(l);
        for (const f of r.component.frameworks) frameworks.add(f);
        if (r.component.packageManager) packageManagers.add(r.component.packageManager);
        for (const tf of r.component.testFrameworks) testFrameworks.add(tf);
        for (const d of r.databases) {
          databases.add(d);
          const set = dbToComponents.get(d) ?? new Set<string>();
          set.add(r.component.id);
          dbToComponents.set(d, set);
        }
        for (const ext of r.externalIntegrations) externalIntegrations.add(ext);
        for (const ep of r.entryPoints) {
          if (!entryPoints.includes(ep)) entryPoints.push(ep);
        }
        for (const c of r.commands) {
          detectedCommands.push(c);
          if (c.stageType === 'build') buildTools.add(c.command);
        }
        for (const mc of r.missingConfigs) missingConfigurations.push(mc);

        if (relDir !== '.') {
          monorepoApps.push({
            name: r.component.name,
            relativePath: relDir,
            role:
              r.component.kind === 'frontend' || r.component.kind === 'static'
                ? 'frontend'
                : r.component.kind === 'fullstack'
                ? 'fullstack'
                : r.component.kind === 'backend_api' || r.component.kind === 'graphql_api' || r.component.kind === 'worker'
                ? 'backend'
                : r.component.kind === 'library'
                ? 'library'
                : 'unknown',
            frameworks: r.component.frameworks,
          });
        }
      }
    };

    const scoreDomainText = (text: string, sourceLabel: string) => {
      for (const sig of DOMAIN_SIGNALS) {
        sig.keywords.lastIndex = 0;
        const matches = text.match(sig.keywords);
        if (matches && matches.length > 0) {
          const entry = domainScores.get(sig.domain) ?? { score: 0, evidence: new Set<string>(), pack: sig.pack };
          entry.score += Math.min(matches.length, 6);
          entry.evidence.add(`${sourceLabel}: ${Array.from(new Set(matches.map((m) => m.toLowerCase()))).slice(0, 3).join(', ')}`);
          domainScores.set(sig.domain, entry);
        }
      }
    };

    const walk = (dir: string, depth: number) => {
      if (depth > 5 || fileCount > 1800) return;
      if (depth <= 2) {
        const relDir = path.relative(root, dir).replace(/\\/g, '/') || '.';
        inspectComponentDir(dir, relDir);
      }

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (fileCount > 1800) break;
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
                deploymentConfigs.push(`.github/workflows/${wf}`);
              }
            } catch {
              // ignore
            }
          }
          walk(full, depth + 1);
          continue;
        }

        fileCount++;
        if (entry.name === 'Dockerfile' || entry.name.startsWith('Dockerfile.')) {
          hasDocker = true;
          deploymentConfigs.push(rel);
        } else if (/^docker-compose.*\.ya?ml$/i.test(entry.name) || entry.name === 'compose.yaml') {
          hasDockerCompose = true;
          deploymentConfigs.push(rel);
        } else if (/^(vercel|netlify|render|fly)\.(json|toml|ya?ml)$/i.test(entry.name)) {
          deploymentConfigs.push(rel);
        } else if (entry.name === '.gitlab-ci.yml' || entry.name === 'Jenkinsfile') {
          existingCiConfigs.push(rel);
          deploymentConfigs.push(rel);
        } else if (entry.name.startsWith('.env')) {
          envFilesPresent.push(rel);
        } else if (/migration/i.test(rel) && /\.(sql|js|ts|py|rb|go)$/i.test(entry.name)) {
          migrations.push(rel);
        } else if (/\.(graphql|gql)$/i.test(entry.name)) {
          graphqlFiles.push(rel);
        } else if (/^(openapi|swagger)\.(json|ya?ml)$/i.test(entry.name)) {
          openApiFiles.push(rel);
        }

        if (stat.size < 180_000 && /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|sql|json|ya?ml|html)$/i.test(entry.name)) {
          try {
            const content = fs.readFileSync(full, 'utf8');
            if (/node:sqlite|sqlite3|better-sqlite3|\.sqlite\b/i.test(content)) databases.add('SQLite');
            if (/postgresql:\/\/|postgres:\/\//i.test(content)) databases.add('PostgreSQL');
            if (/mysql:\/\/|mysql2/i.test(content)) databases.add('MySQL');
            if (/mariadb:\/\//i.test(content)) databases.add('MariaDB');
            if (/mongodb(\+srv)?:\/\//i.test(content)) databases.add('MongoDB');
            if (/rediss?:\/\//i.test(content)) databases.add('Redis');
            if (/mssql:\/\/|sqlserver:\/\//i.test(content)) databases.add('Microsoft SQL Server');

            if (/openapi["']?\s*:\s*["']3\.|swagger["']?\s*:\s*["']2\./i.test(content) && !openApiFiles.includes(rel)) {
              openApiFiles.push(rel);
            }

            // Detect routes across Express/Fastify/Hono/FastAPI/Flask/Go/Rust
            const routeRegex = /\b(?:app|router|server)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/gi;
            let rm: RegExpExecArray | null;
            while ((rm = routeRegex.exec(content)) !== null) {
              if (apiRoutes.length < 80) apiRoutes.push({ method: rm[1].toUpperCase(), path: rm[2], file: rel });
            }
            const pyRouteRegex = /@(?:app|router)\.(get|post|put|patch|delete|route)\s*\(\s*['"`]([^'"`]+)['"`]/gi;
            while ((rm = pyRouteRegex.exec(content)) !== null) {
              if (apiRoutes.length < 80) apiRoutes.push({ method: rm[1].toUpperCase(), path: rm[2], file: rel });
            }
            const rawHttpRegex = /pathname\s*===?\s*['"`](\/[^'"`]+)['"`]|url\s*===?\s*['"`](\/[^'"`]+)['"`]/g;
            while ((rm = rawHttpRegex.exec(content)) !== null) {
              const p = rm[1] || rm[2];
              if (p && apiRoutes.length < 80 && !apiRoutes.some((r) => r.path === p && r.file === rel)) {
                apiRoutes.push({ method: 'HTTP', path: p, file: rel });
              }
            }

            const envRegex = /(?:process\.env\.|os\.environ(?:\.get)?\(\s*['"]|os\.Getenv\(\s*['"]|env::var\(\s*['"])([A-Z][A-Z0-9_]{1,40})/g;
            let em: RegExpExecArray | null;
            while ((em = envRegex.exec(content)) !== null) {
              if (em[1]) envReferences.add(em[1]);
            }

            if (/(?:^|\/)(index|main|server|app|worker)\.(ts|js|mjs|tsx|jsx|py|go|rs)$/i.test(rel) && !entryPoints.includes(rel)) {
              entryPoints.push(rel);
            }

            // Lightweight domain signal scoring (never invents business logic)
            if (/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|sql|html)$/i.test(entry.name)) {
              scoreDomainText(content.slice(0, 8000), rel);
            }
          } catch {
            // ignore unreadable files
          }
        }
      }
    };

    walk(root, 0);

    if (opts?.frontendSubdir) {
      const fDir = this.security.resolveSafeProjectPath(root, opts.frontendSubdir);
      if (fs.existsSync(fDir)) inspectComponentDir(fDir, opts.frontendSubdir);
    }
    if (opts?.backendSubdir) {
      const bDir = this.security.resolveSafeProjectPath(root, opts.backendSubdir);
      if (fs.existsSync(bDir)) inspectComponentDir(bDir, opts.backendSubdir);
    }

    // Attach API/GraphQL spec files to owning components
    for (const comp of components) {
      const prefix = comp.relativePath === '.' ? '' : `${comp.relativePath}/`;
      comp.apiSpecFiles = openApiFiles.filter((f) => !prefix || f.startsWith(prefix));
      comp.graphqlSchemas = graphqlFiles.filter((f) => !prefix || f.startsWith(prefix));
      if (comp.graphqlSchemas.length > 0 && comp.kind === 'backend_api') {
        comp.kind = 'graphql_api';
      }
    }

    // Build topology graph between components and databases
    const topology: TopologyEdge[] = [];
    const frontendComps = components.filter((c) => c.kind === 'frontend' || c.kind === 'static');
    const backendComps = components.filter((c) => c.kind === 'backend_api' || c.kind === 'graphql_api' || c.kind === 'fullstack');
    const workerComps = components.filter((c) => c.kind === 'worker' || c.kind === 'scheduled_job');

    for (const fe of frontendComps) {
      for (const be of backendComps) {
        if (fe.id !== be.id) {
          fe.dependsOn.push(be.id);
          topology.push({ from: fe.id, to: be.id, relationship: 'calls_api', label: `${fe.name} calls ${be.name}` });
        }
      }
    }

    const dbList = Array.from(databases);
    const dbProfiles = dbList.map((displayName) => {
      const norm = normalizeDbEngine(displayName);
      const id = `db-${norm.engine}`;
      const compIds = Array.from(dbToComponents.get(displayName) ?? []);
      const owningComps = compIds.length > 0 ? compIds : backendComps.map((c) => c.id);
      for (const cid of owningComps) {
        topology.push({ from: cid, to: id, relationship: 'uses_database', label: `uses ${displayName}` });
      }
      return {
        id,
        engine: norm.engine,
        displayName,
        detectedInComponents: owningComps,
        migrations: migrations.filter((m) => m.endsWith('.sql') || norm.engine !== 'redis'),
        envVarHint: norm.envVarHint,
      };
    });

    for (const w of workerComps) {
      for (const be of backendComps) {
        if (w.id !== be.id) {
          topology.push({ from: be.id, to: w.id, relationship: 'publishes_queue', label: `enqueues jobs for ${w.name}` });
        }
      }
    }

    // Independent Architecture Classification
    const archSecondary: ApplicationArchitecture[] = [];
    let archPrimary: ApplicationArchitecture = 'unknown';
    const distinctServices = components.filter((c) => ['backend_api', 'graphql_api', 'worker', 'scheduled_job'].includes(c.kind));
    if (distinctServices.length >= 2 && (backendComps.length >= 2 || hasDockerCompose)) {
      archPrimary = 'microservices';
    } else if (frontendComps.length > 0 && backendComps.length > 0) {
      archPrimary = 'fullstack_monolith';
    } else if (components.some((c) => c.kind === 'fullstack')) {
      archPrimary = 'fullstack_monolith';
    } else if (components.some((c) => c.kind === 'graphql_api')) {
      archPrimary = 'graphql_api';
    } else if (components.some((c) => c.kind === 'backend_api')) {
      archPrimary = 'backend_api';
    } else if (components.some((c) => c.kind === 'frontend')) {
      archPrimary = 'frontend_spa';
    } else if (components.some((c) => c.kind === 'static')) {
      archPrimary = 'static_website';
    } else if (components.some((c) => c.kind === 'scheduled_job')) {
      archPrimary = 'scheduled_job';
    } else if (components.some((c) => c.kind === 'worker')) {
      archPrimary = 'background_worker';
    } else if (components.some((c) => c.kind === 'cli')) {
      archPrimary = 'cli';
    } else if (components.some((c) => c.kind === 'library')) {
      archPrimary = 'library';
    }

    if (workerComps.length > 0 && archPrimary !== 'background_worker' && archPrimary !== 'scheduled_job') {
      archSecondary.push(workerComps.some((w) => w.kind === 'scheduled_job') ? 'scheduled_job' : 'background_worker');
    }
    if (graphqlFiles.length > 0 && archPrimary !== 'graphql_api') archSecondary.push('graphql_api');

    // Independent Business Domain Classification (optional & non-binding)
    let topDomain: BusinessDomain = 'generic';
    let topScore = 0;
    let topEvidence: string[] = [];
    let suggestedPack: DomainPackId | null = null;
    for (const [dom, info] of domainScores.entries()) {
      if (info.score > topScore) {
        topDomain = dom;
        topScore = info.score;
        topEvidence = Array.from(info.evidence).slice(0, 4);
        suggestedPack = info.pack;
      }
    }
    if (topScore < 2) {
      topDomain = 'generic';
      topEvidence = [];
      suggestedPack = null;
    }

    if (!detectedCommands.some((c) => c.stageType === 'test') && archPrimary !== 'static_website') {
      missingConfigurations.push({
        severity: 'Medium',
        item: 'Automated test suite not configured',
        recommendation: 'Add a test command (e.g., package.json "test", pytest, go test, or cargo test) so VibeCI can verify application logic.',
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
        recommendation: 'Create a .gitignore excluding .env, dependencies, and build outputs.',
      });
    }

    const fwList = Array.from(frameworks);
    const langList = Array.from(languages);
    const toolchainsMap = this.adapters.probeToolchains(false, opts?.toolchainOverrides);

    const frameworkSupport: FrameworkSupportEntry[] = fwList.map((name) => {
      const owningComp = components.find((c) => c.frameworks.includes(name));
      const isFirstClass = FIRST_CLASS_FRAMEWORKS.has(name) && (owningComp ? owningComp.supportStatus === 'FIRST_CLASS' : true);
      return {
        name,
        supportLevel: isFirstClass ? 'first_class' : 'detected_only',
        detected: true,
        analyzed: true,
        note: isFirstClass
          ? `Supported via ${owningComp?.adapterId ?? 'core'} adapter (runtime ready).`
          : owningComp && owningComp.supportStatus === 'UNAVAILABLE'
          ? `Adapter available (${owningComp.adapterId}), but local runtime is not installed (${owningComp.notes[0] ?? 'install toolchain'}).`
          : 'Detected via manifest only — full execution adapter not yet verified.',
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
          ? `External ${database} detected. Configure a dedicated local test database or enable Docker container isolation.`
          : `External ${database} detected and Docker is unavailable. Configure a dedicated local test ${database} URL explicitly; VibeCI refuses to substitute SQLite or touch production.`,
      };
    });

    const primaryStackSupported = components.some((c) => c.supportStatus === 'FIRST_CLASS');

    const profile: ApplicationProfile = {
      profileVersion: 1,
      projectName: path.basename(root),
      generatedAt: new Date().toISOString(),
      userEdited: false,
      businessDomain: {
        primary: topDomain,
        confidence: topScore === 0 ? 0 : Math.min(0.95, 0.35 + topScore * 0.08),
        evidence: topEvidence,
        optionalPackSuggested: suggestedPack,
      },
      architecture: {
        primary: archPrimary,
        secondary: archSecondary,
        confidence: components.length > 0 ? 0.85 : 0.3,
        summary: `${archPrimary.replace(/_/g, ' ')} with ${components.length} component(s) and ${dbProfiles.length} database engine(s).`,
      },
      languages: langList,
      frameworks: fwList,
      runtimes: Array.from(toolchainsMap.values()).filter(
        (t) =>
          t.available ||
          components.some((c) => c.adapterId.includes(t.name) || c.packageManager === t.name || c.languages.some((l) => l.toLowerCase() === t.name))
      ),
      packageManagers: Array.from(packageManagers),
      buildTools: Array.from(buildTools),
      components,
      topology,
      databases: dbProfiles,
      externalIntegrations: Array.from(externalIntegrations),
      testFrameworks: Array.from(testFrameworks),
      apiSpecs: {
        openApiFiles,
        graphqlFiles,
        detectedRoutesCount: apiRoutes.length,
      },
      deploymentConfigs,
      supportCapabilities: components.map((c) => ({
        ecosystem: `${c.name} (${c.frameworks.join(', ')})`,
        adapterId: c.adapterId,
        status: c.supportStatus,
        runtimeAvailable: c.runtimeAvailable,
        limitations: c.notes,
      })),
      missingConfigurations,
    };

    const architectureSummary = [
      `Classified as ${archPrimary.replace(/_/g, ' ')}`,
      topDomain !== 'generic' ? `(optional domain hint: ${topDomain})` : '(domain-agnostic)',
      `using ${langList.length ? langList.join(', ') : 'unknown language'}`,
      fwList.length ? `[${fwList.join(', ')}]` : '',
      dbList.length ? `with ${dbList.join(', ')}` : '(no database)',
      `across ${components.length} component(s) and ${fileCount} files.`,
    ]
      .filter(Boolean)
      .join(' ');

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
      entryPoints: entryPoints.slice(0, 20),
      apiRoutes,
      migrations,
      envReferences: Array.from(envReferences).sort(),
      envFilesPresent,
      monorepoApps,
      detectedCommands,
      missingConfigurations,
      architectureSummary,
      fileCount,
      profile,
    };
  }
}
