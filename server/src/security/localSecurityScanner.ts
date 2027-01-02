import fs from 'node:fs';
import path from 'node:path';
import type {
  ApplicationProfile,
  NetworkMode,
  ProjectAnalysis,
  SecurityScanReport,
  SecurityScannerResult,
  Severity,
} from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { SecurityEngine } from './securityEngine.js';
import type { ProcessManager } from '../core/processManager.js';

export interface CachedAdvisory {
  id: string;
  packageName: string;
  severity: Severity;
  title: string;
  fixedIn?: string;
}

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const STATIC_CONFIG_RULES: Array<{
  rule: string;
  severity: Severity;
  regex: RegExp;
  message: string;
  fix: string;
}> = [
  {
    rule: 'Insecure TLS Verification Disabled',
    severity: 'High',
    regex: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/i,
    message: 'TLS certificate validation is explicitly disabled.',
    fix: 'Remove rejectUnauthorized: false / NODE_TLS_REJECT_UNAUTHORIZED=0 and trust proper certificates.',
  },
  {
    rule: 'Database SSL Explicitly Disabled',
    severity: 'Medium',
    regex: /sslmode=disable/i,
    message: 'Database connection disables SSL transport encryption.',
    fix: 'Use sslmode=require for non-loopback database connections.',
  },
  {
    rule: 'Wildcard CORS With Credentials',
    severity: 'High',
    regex: /Access-Control-Allow-Origin['"`]\s*[:,]\s*['"`]\*['"`][\s\S]{0,120}Access-Control-Allow-Credentials['"`]\s*[:,]\s*['"`]?true/i,
    message: 'Wildcard CORS combined with credentials weakens cross-origin protection.',
    fix: 'Allowlist explicit trusted origins instead of "*" when credentials are enabled.',
  },
  {
    rule: 'Dynamic Code Execution (eval / new Function)',
    severity: 'Medium',
    regex: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    message: 'Dynamic code evaluation can introduce injection risks if fed untrusted input.',
    fix: 'Replace eval/new Function with safe parsers or explicit dispatch maps.',
  },
];

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target', '__pycache__', '.venv', 'coverage', '.vibeci']);

export class LocalSecurityScanner {
  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine,
    private readonly processManager: ProcessManager
  ) {}

  public async updateLocalCache(
    ecosystem: string,
    advisories: CachedAdvisory[],
    updatedAt = new Date().toISOString()
  ): Promise<void> {
    await this.repo.run(
      `INSERT INTO local_vuln_cache (ecosystem, updated_at, advisories_json)
       VALUES (?, ?, ?)
       ON CONFLICT(ecosystem) DO UPDATE SET updated_at = excluded.updated_at, advisories_json = excluded.advisories_json`,
      [ecosystem.toLowerCase(), updatedAt, JSON.stringify(advisories)]
    );
  }

  public async getCacheEntry(ecosystem: string): Promise<{
    freshness: 'fresh' | 'stale' | 'empty';
    updatedAt: string | null;
    advisories: CachedAdvisory[];
  }> {
    const row = await this.repo.get('SELECT updated_at, advisories_json FROM local_vuln_cache WHERE ecosystem = ?', [
      ecosystem.toLowerCase(),
    ]);
    if (!row) return { freshness: 'empty', updatedAt: null, advisories: [] };
    const updatedAt = String(row.updated_at);
    const ageMs = Date.now() - Date.parse(updatedAt);
    const freshness = Number.isFinite(ageMs) && ageMs <= CACHE_TTL_MS ? 'fresh' : 'stale';
    try {
      return { freshness, updatedAt, advisories: JSON.parse(String(row.advisories_json)) as CachedAdvisory[] };
    } catch {
      return { freshness: 'empty', updatedAt: null, advisories: [] };
    }
  }

  private scanStaticSecurityPatterns(projectRoot: string): SecurityScannerResult['findings'] {
    const findings: SecurityScannerResult['findings'] = [];
    let scanned = 0;
    const walk = (dir: string, depth: number) => {
      if (depth > 4 || scanned > 250 || findings.length >= 25) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (SKIP_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full, depth + 1);
        else if (st.isFile() && st.size < 160_000 && /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|php|rb|yml|yaml|env)$/i.test(e.name)) {
          scanned++;
          if (/\.test\.|\.spec\.|tests\//i.test(full.replace(/\\/g, '/'))) continue;
          const rel = path.relative(projectRoot, full).replace(/\\/g, '/');
          try {
            const content = fs.readFileSync(full, 'utf8');
            for (const rule of STATIC_CONFIG_RULES) {
              if (rule.regex.test(content)) {
                findings.push({
                  severity: rule.severity,
                  rule: rule.rule,
                  target: rel,
                  message: rule.message,
                  suggestedFix: rule.fix,
                });
              }
            }
          } catch {
            // ignore
          }
        }
      }
    };
    walk(projectRoot, 0);
    return findings;
  }

  private extractDeclaredPackages(projectRoot: string, ecosystem: string): string[] {
    const names = new Set<string>();
    if (ecosystem === 'npm' || ecosystem === 'pnpm' || ecosystem === 'yarn' || ecosystem === 'bun') {
      const pkgPath = path.join(projectRoot, 'package.json');
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          for (const k of Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) })) names.add(k);
        } catch {
          // ignore
        }
      }
    } else if (ecosystem === 'python') {
      const reqPath = path.join(projectRoot, 'requirements.txt');
      if (fs.existsSync(reqPath)) {
        for (const line of fs.readFileSync(reqPath, 'utf8').split(/\r?\n/)) {
          const m = line.trim().match(/^([A-Za-z0-9_.-]+)/);
          if (m && !line.trim().startsWith('#')) names.add(m[1].toLowerCase());
        }
      }
    } else if (ecosystem === 'go') {
      const modPath = path.join(projectRoot, 'go.mod');
      if (fs.existsSync(modPath)) {
        for (const line of fs.readFileSync(modPath, 'utf8').split(/\r?\n/)) {
          const m = line.trim().match(/^([a-z0-9.-]+\/[^\s]+)\s+v/i);
          if (m) names.add(m[1]);
        }
      }
    } else if (ecosystem === 'rust') {
      const cargoPath = path.join(projectRoot, 'Cargo.toml');
      if (fs.existsSync(cargoPath)) {
        for (const line of fs.readFileSync(cargoPath, 'utf8').split(/\r?\n/)) {
          const m = line.trim().match(/^([a-z0-9_-]+)\s*=\s*["'{]/i);
          if (m && !['name', 'version', 'edition', 'description'].includes(m[1])) names.add(m[1]);
        }
      }
    }
    return Array.from(names);
  }

  public async scanProject(params: {
    projectRoot: string;
    analysis: ProjectAnalysis;
    networkMode: NetworkMode;
    runId?: string;
  }): Promise<SecurityScanReport> {
    const { projectRoot, analysis, networkMode } = params;
    const profile: ApplicationProfile | undefined = analysis.profile;
    const scanners: SecurityScannerResult[] = [];
    const gaps: string[] = [];

    // 1. Always-offline Secret Scanner
    const secretFindings = this.security.scanProjectSecrets(projectRoot);
    const critSecrets = secretFindings.filter((f) => f.severity === 'Critical').length;
    const highSecrets = secretFindings.filter((f) => f.severity === 'High').length;
    scanners.push({
      scannerId: 'local-secret-scanner',
      ecosystem: 'all',
      status: critSecrets > 0 || highSecrets > 0 ? 'failed' : 'passed',
      offlineCompatible: true,
      cacheFreshness: 'not_applicable',
      vulnerabilityCount: secretFindings.length,
      criticalCount: critSecrets,
      highCount: highSecrets,
      findings: secretFindings.map((f) => ({
        severity: f.severity,
        rule: f.rule,
        target: `${f.filePath}:${f.line}`,
        message: `${f.rule} detected: ${f.snippet}`,
        suggestedFix: 'Move secret into OS credential vault or gitignored .env file and rotate the credential.',
      })),
      summary:
        secretFindings.length === 0
          ? 'No hardcoded secrets detected.'
          : `Detected ${secretFindings.length} exposed secret(s) (${critSecrets} critical, ${highSecrets} high).`,
    });

    // 2. Always-offline Static Config / Auth / Env / DB Security Scanner
    const configFindings = this.scanStaticSecurityPatterns(projectRoot);
    const highConfig = configFindings.filter((f) => f.severity === 'Critical' || f.severity === 'High').length;
    scanners.push({
      scannerId: 'local-config-security',
      ecosystem: 'all',
      status: highConfig > 0 ? 'failed' : 'passed',
      offlineCompatible: true,
      cacheFreshness: 'not_applicable',
      vulnerabilityCount: configFindings.length,
      criticalCount: configFindings.filter((f) => f.severity === 'Critical').length,
      highCount: configFindings.filter((f) => f.severity === 'High').length,
      findings: configFindings,
      summary:
        configFindings.length === 0
          ? 'Static security configuration checks passed.'
          : `Found ${configFindings.length} insecure configuration pattern(s).`,
    });

    // 3. Ecosystem-Specific Dependency Vulnerability Scanners
    const ecosystems = new Set<string>();
    for (const pm of analysis.packageManagers) {
      if (pm === 'cargo') ecosystems.add('rust');
      else if (pm === 'pip' || pm === 'uv' || pm === 'poetry') ecosystems.add('python');
      else if (pm === 'go-modules') ecosystems.add('go');
      else ecosystems.add(pm);
    }
    if (profile) {
      for (const comp of profile.components) {
        if (comp.adapterId === 'python') ecosystems.add('python');
        else if (comp.adapterId === 'go') ecosystems.add('go');
        else if (comp.adapterId === 'rust') ecosystems.add('rust');
        else if (comp.adapterId === 'java-maven' || comp.adapterId === 'java-gradle') ecosystems.add('java');
        else if (comp.adapterId === 'dotnet') ecosystems.add('dotnet');
        else if (comp.adapterId === 'php-composer') ecosystems.add('php');
      }
    }

    let knownVulnTotal: number | null = 0;

    for (const eco of ecosystems) {
      const declaredPkgs = this.extractDeclaredPackages(projectRoot, eco);

      // Zero declared third-party packages -> dependency scan is genuinely NOT_APPLICABLE (not a gap!)
      if (declaredPkgs.length === 0 && !fs.existsSync(path.join(projectRoot, 'package-lock.json'))) {
        scanners.push({
          scannerId: `deps-${eco}`,
          ecosystem: eco,
          status: 'not_applicable',
          offlineCompatible: true,
          cacheFreshness: 'not_applicable',
          vulnerabilityCount: 0,
          criticalCount: 0,
          highCount: 0,
          findings: [],
          summary: `No external ${eco} dependencies declared; dependency vulnerability scan not applicable.`,
        });
        continue;
      }

      const cache = await this.getCacheEntry(eco);

      // STRICT OFFLINE MODE: NEVER hit remote registry! Rely strictly on local cache.
      if (networkMode === 'strict_offline') {
        if (cache.freshness === 'empty') {
          knownVulnTotal = null;
          const msg = `Dependency vulnerability scan for ${eco} is unavailable in STRICT OFFLINE mode (local vulnerability cache is empty).`;
          gaps.push(msg);
          scanners.push({
            scannerId: `deps-${eco}`,
            ecosystem: eco,
            status: 'unavailable',
            offlineCompatible: true,
            cacheFreshness: 'empty',
            vulnerabilityCount: null,
            criticalCount: 0,
            highCount: 0,
            findings: [],
            summary: msg,
          });
          continue;
        }

        const matched = cache.advisories.filter((adv) =>
          declaredPkgs.some((p) => p.toLowerCase() === adv.packageName.toLowerCase())
        );
        const crit = matched.filter((a) => a.severity === 'Critical').length;
        const high = matched.filter((a) => a.severity === 'High').length;
        if (knownVulnTotal !== null) knownVulnTotal += crit + high;

        if (cache.freshness === 'stale') {
          gaps.push(`Local vulnerability cache for ${eco} is stale (last updated ${cache.updatedAt}); update cache when online.`);
        }

        scanners.push({
          scannerId: `deps-${eco}`,
          ecosystem: eco,
          status: crit > 0 || high > 0 ? 'failed' : cache.freshness === 'stale' ? 'incomplete' : 'passed',
          offlineCompatible: true,
          cacheFreshness: cache.freshness,
          vulnerabilityCount: matched.length,
          criticalCount: crit,
          highCount: high,
          findings: matched.map((a) => ({
            severity: a.severity,
            rule: a.id,
            target: a.packageName,
            message: `${a.title} in ${a.packageName}`,
            suggestedFix: a.fixedIn ? `Upgrade ${a.packageName} to ${a.fixedIn}.` : `Upgrade or replace ${a.packageName}.`,
          })),
          summary:
            cache.freshness === 'stale'
              ? `Scanned ${declaredPkgs.length} ${eco} package(s) against stale offline cache (${matched.length} finding(s)).`
              : `Scanned ${declaredPkgs.length} ${eco} package(s) against fresh offline cache (${matched.length} finding(s)).`,
        });
        continue;
      }

      // LOCAL MODE: check live npm audit when package-lock.json exists, or local cache / CLI for other ecosystems
      if (eco === 'npm' && fs.existsSync(path.join(projectRoot, 'package-lock.json'))) {
        const auditRes = await this.processManager.runCommand({
          taskId: `sec-audit-${params.runId ?? Date.now()}`,
          command: 'npm',
          args: ['audit', '--json', '--audit-level=high'],
          cwd: projectRoot,
          timeoutMs: 25_000,
        });
        let parsedMeta: { critical?: number; high?: number; moderate?: number; low?: number } | null = null;
        try {
          const parsed = JSON.parse(auditRes.stdout || '{}');
          if (parsed?.metadata?.vulnerabilities) parsedMeta = parsed.metadata.vulnerabilities;
        } catch {
          parsedMeta = null;
        }

        if (parsedMeta) {
          const crit = Number(parsedMeta.critical ?? 0);
          const high = Number(parsedMeta.high ?? 0);
          if (knownVulnTotal !== null) knownVulnTotal += crit + high;
          scanners.push({
            scannerId: 'deps-npm',
            ecosystem: 'npm',
            status: crit + high > 0 ? 'failed' : 'passed',
            offlineCompatible: false,
            cacheFreshness: 'live',
            vulnerabilityCount: crit + high + Number(parsedMeta.moderate ?? 0) + Number(parsedMeta.low ?? 0),
            criticalCount: crit,
            highCount: high,
            findings:
              crit + high > 0
                ? [
                    {
                      severity: crit > 0 ? 'Critical' : 'High',
                      rule: 'npm-audit',
                      target: 'package-lock.json',
                      message: `npm audit reported ${crit} critical and ${high} high vulnerabilities.`,
                      suggestedFix: 'Run `npm audit fix` or upgrade affected dependencies.',
                    },
                  ]
                : [],
            summary: `npm audit completed: critical=${crit}, high=${high}, moderate=${parsedMeta.moderate ?? 0}, low=${parsedMeta.low ?? 0}.`,
          });
        } else {
          // NEVER report 0 vulnerabilities when npm audit could not run!
          knownVulnTotal = null;
          const msg = 'npm dependency audit could not reach registry (unavailable offline) and no fresh local cache exists.';
          gaps.push(msg);
          scanners.push({
            scannerId: 'deps-npm',
            ecosystem: 'npm',
            status: 'unavailable',
            offlineCompatible: false,
            cacheFreshness: cache.freshness,
            vulnerabilityCount: null,
            criticalCount: 0,
            highCount: 0,
            findings: [],
            summary: msg,
          });
        }
      } else if (cache.freshness === 'fresh') {
        const matched = cache.advisories.filter((adv) =>
          declaredPkgs.some((p) => p.toLowerCase() === adv.packageName.toLowerCase())
        );
        const crit = matched.filter((a) => a.severity === 'Critical').length;
        const high = matched.filter((a) => a.severity === 'High').length;
        if (knownVulnTotal !== null) knownVulnTotal += crit + high;
        scanners.push({
          scannerId: `deps-${eco}`,
          ecosystem: eco,
          status: crit + high > 0 ? 'failed' : 'passed',
          offlineCompatible: true,
          cacheFreshness: 'fresh',
          vulnerabilityCount: matched.length,
          criticalCount: crit,
          highCount: high,
          findings: matched.map((a) => ({
            severity: a.severity,
            rule: a.id,
            target: a.packageName,
            message: `${a.title} in ${a.packageName}`,
            suggestedFix: a.fixedIn ? `Upgrade ${a.packageName} to ${a.fixedIn}.` : `Upgrade ${a.packageName}.`,
          })),
          summary: `Scanned ${declaredPkgs.length} ${eco} package(s) via fresh local cache (${matched.length} finding(s)).`,
        });
      } else {
        // Honest reporting: do NOT convert missing scanner into 0 vulnerabilities!
        knownVulnTotal = null;
        const msg =
          cache.freshness === 'stale'
            ? `Dependency scanner for ${eco} has a stale local cache (${cache.updatedAt}) and no live scanner ran.`
            : `No local dependency vulnerability scanner or fresh offline cache configured for ${eco} (${declaredPkgs.length} package(s) unverified).`;
        gaps.push(msg);
        scanners.push({
          scannerId: `deps-${eco}`,
          ecosystem: eco,
          status: 'incomplete',
          offlineCompatible: true,
          cacheFreshness: cache.freshness,
          vulnerabilityCount: null,
          criticalCount: 0,
          highCount: 0,
          findings: [],
          summary: msg,
        });
      }
    }

    const anyFailed = scanners.some((s) => s.status === 'failed');
    const anyGap = gaps.length > 0 || scanners.some((s) => s.status === 'unavailable' || s.status === 'incomplete');
    const coverageStatus: SecurityScanReport['coverageStatus'] = anyGap ? 'incomplete' : 'complete';
    const overallStatus: SecurityScanReport['overallStatus'] = anyFailed
      ? 'failed'
      : anyGap
      ? 'passed_with_gaps'
      : 'passed';

    const summary = anyFailed
      ? `Security scan failed: ${secretFindings.length} secret finding(s), ${configFindings.length} config issue(s), vulnerabilities detected.`
      : anyGap
      ? `Static secret/config checks passed, but dependency vulnerability coverage is incomplete (${gaps[0]}).`
      : `Security scan passed with complete coverage across ${scanners.length} scanner(s) (${networkMode} mode).`;

    return {
      scannedAt: new Date().toISOString(),
      networkMode,
      overallStatus,
      coverageStatus,
      scanners,
      secretFindingsCount: secretFindings.length,
      configFindingsCount: configFindings.length,
      knownVulnerabilityCount: knownVulnTotal,
      gaps,
      summary,
    };
  }
}
