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

export interface DeclaredPackage {
  name: string;
  version: string | null;
}

export interface ExtractedPackageInventory {
  packages: DeclaredPackage[];
  manifestsFound: string[];
  unparsedManifests: string[];
}

function compareSemverTuple(a: string, b: string): number | null {
  const ma = a.replace(/^[^0-9]*/, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  const mb = b.replace(/^[^0-9]*/, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!ma || !mb) return null;
  const va = [Number(ma[1]), Number(ma[2] ?? 0), Number(ma[3] ?? 0)];
  const vb = [Number(mb[1]), Number(mb[2] ?? 0), Number(mb[3] ?? 0)];
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i];
  }
  return 0;
}

function packageMatchesAdvisory(pkg: DeclaredPackage, adv: CachedAdvisory): boolean {
  if (pkg.name.toLowerCase() !== adv.packageName.toLowerCase()) return false;
  if (pkg.version && adv.fixedIn) {
    const cmp = compareSemverTuple(pkg.version, adv.fixedIn);
    if (cmp !== null && cmp >= 0) return false; // already on or above fixedIn version
  }
  return true;
}

function parsePyprojectToml(content: string): DeclaredPackage[] {
  const out: DeclaredPackage[] = [];
  const lines = content.split(/\r?\n/);
  let section = '';
  let inDepsArray = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;

    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1].trim().toLowerCase();
      inDepsArray = false;
      continue;
    }

    // PEP 621 [project] dependencies = [ ... ] or [project.optional-dependencies]
    if (section === 'project' || section === 'project.optional-dependencies') {
      if (/^dependencies\s*=\s*\[/i.test(line) || (section === 'project.optional-dependencies' && /=\s*\[/.test(line))) {
        inDepsArray = true;
      }
      if (inDepsArray) {
        for (const m of line.matchAll(/["']([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?(?:\s*([~=!<>]=?\s*[0-9A-Za-z.*+-]+))?[^"']*["']/g)) {
          out.push({ name: m[1].toLowerCase(), version: m[2]?.replace(/^[~=!<>=\s]+/, '') || null });
        }
        if (line.includes(']')) inDepsArray = false;
      }
      continue;
    }

    // Poetry [tool.poetry.dependencies] or [tool.poetry.group.*.dependencies]
    if (section === 'tool.poetry.dependencies' || /^tool\.poetry\.(dev-dependencies|group\.[^.]+\.dependencies)$/.test(section)) {
      const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
      if (kv && kv[1].toLowerCase() !== 'python') {
        const verMatch = kv[2].match(/["']([^"']+)["']/);
        out.push({ name: kv[1].toLowerCase(), version: verMatch ? verMatch[1] : null });
      }
    }
  }
  return out;
}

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

  public extractDeclaredPackages(
    projectRoot: string,
    ecosystem: string,
    componentDirs?: string[]
  ): ExtractedPackageInventory {
    const pkgMap = new Map<string, DeclaredPackage>();
    const manifestsFound = new Set<string>();
    const unparsedManifests = new Set<string>();

    const addPkg = (name: string, version: string | null = null) => {
      const clean = name.trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      const existing = pkgMap.get(key);
      if (!existing || (!existing.version && version)) {
        pkgMap.set(key, { name: clean, version });
      }
    };

    const searchDirs = Array.from(
      new Set([
        projectRoot,
        ...(componentDirs ?? []).map((rel) => (rel === '.' ? projectRoot : path.join(projectRoot, rel))),
      ])
    ).filter((d) => fs.existsSync(d));

    for (const dir of searchDirs) {
      const relPrefix = path.relative(projectRoot, dir).replace(/\\/g, '/');
      const labelFor = (file: string) => (relPrefix ? `${relPrefix}/${file}` : file);

      if (ecosystem === 'npm' || ecosystem === 'pnpm' || ecosystem === 'yarn' || ecosystem === 'bun') {
        const pkgPath = path.join(dir, 'package.json');
        if (fs.existsSync(pkgPath)) {
          manifestsFound.add(labelFor('package.json'));
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            const allDeps: Record<string, unknown> = {
              ...(pkg.dependencies ?? {}),
              ...(pkg.devDependencies ?? {}),
              ...(pkg.optionalDependencies ?? {}),
            };
            for (const [k, v] of Object.entries(allDeps)) {
              addPkg(k, typeof v === 'string' ? v : null);
            }
          } catch {
            unparsedManifests.add(labelFor('package.json'));
          }
        }
        const lockPath = path.join(dir, 'package-lock.json');
        if (fs.existsSync(lockPath)) {
          manifestsFound.add(labelFor('package-lock.json'));
          try {
            const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            for (const [k, v] of Object.entries<any>(lock.packages ?? {})) {
              const nmIdx = k.lastIndexOf('node_modules/');
              if (nmIdx >= 0) {
                const name = k.slice(nmIdx + 'node_modules/'.length);
                addPkg(name, typeof v?.version === 'string' ? v.version : null);
              }
            }
          } catch {
            unparsedManifests.add(labelFor('package-lock.json'));
          }
        }
        const pnpmLock = path.join(dir, 'pnpm-lock.yaml');
        if (fs.existsSync(pnpmLock)) {
          manifestsFound.add(labelFor('pnpm-lock.yaml'));
          try {
            const content = fs.readFileSync(pnpmLock, 'utf8');
            for (const m of content.matchAll(/^\s{2,4}['"]?(@?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?)@([0-9][^:'"\s(]*)/gim)) {
              addPkg(m[1], m[2]);
            }
          } catch {
            unparsedManifests.add(labelFor('pnpm-lock.yaml'));
          }
        }
        const yarnLock = path.join(dir, 'yarn.lock');
        if (fs.existsSync(yarnLock)) {
          manifestsFound.add(labelFor('yarn.lock'));
          try {
            const content = fs.readFileSync(yarnLock, 'utf8');
            for (const m of content.matchAll(/^"?(@?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?)@[^"\n:]+"?:\s*\n\s+version\s+"?([^"\n]+)"?/gim)) {
              addPkg(m[1], m[2]);
            }
          } catch {
            unparsedManifests.add(labelFor('yarn.lock'));
          }
        }
        if (fs.existsSync(path.join(dir, 'bun.lockb'))) {
          manifestsFound.add(labelFor('bun.lockb'));
          if (pkgMap.size === 0) unparsedManifests.add(labelFor('bun.lockb'));
        }
      } else if (ecosystem === 'python') {
        for (const reqFile of ['requirements.txt', 'requirements-dev.txt']) {
          const reqPath = path.join(dir, reqFile);
          if (fs.existsSync(reqPath)) {
            manifestsFound.add(labelFor(reqFile));
            for (const line of fs.readFileSync(reqPath, 'utf8').split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) continue;
              const m = trimmed.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?(?:\s*(?:==|>=|<=|~=|!=|>|<)\s*([0-9A-Za-z.*+-]+))?/);
              if (m) addPkg(m[1].toLowerCase(), m[2] ?? null);
            }
          }
        }
        const pyprojPath = path.join(dir, 'pyproject.toml');
        if (fs.existsSync(pyprojPath)) {
          manifestsFound.add(labelFor('pyproject.toml'));
          try {
            const parsed = parsePyprojectToml(fs.readFileSync(pyprojPath, 'utf8'));
            for (const p of parsed) addPkg(p.name, p.version);
            if (parsed.length === 0 && /dependencies/i.test(fs.readFileSync(pyprojPath, 'utf8'))) {
              unparsedManifests.add(labelFor('pyproject.toml'));
            }
          } catch {
            unparsedManifests.add(labelFor('pyproject.toml'));
          }
        }
        const pipfile = path.join(dir, 'Pipfile');
        if (fs.existsSync(pipfile)) {
          manifestsFound.add(labelFor('Pipfile'));
          const content = fs.readFileSync(pipfile, 'utf8');
          let inPkgSec = false;
          for (const line of content.split(/\r?\n/)) {
            const t = line.trim();
            if (/^\[(?:dev-)?packages\]$/i.test(t)) { inPkgSec = true; continue; }
            if (t.startsWith('[')) { inPkgSec = false; continue; }
            if (inPkgSec) {
              const m = t.match(/^([A-Za-z0-9_.-]+)\s*=\s*["']([^"']+)["']/);
              if (m) addPkg(m[1].toLowerCase(), m[2]);
            }
          }
        }
      } else if (ecosystem === 'go') {
        const modPath = path.join(dir, 'go.mod');
        if (fs.existsSync(modPath)) {
          manifestsFound.add(labelFor('go.mod'));
          for (const line of fs.readFileSync(modPath, 'utf8').split(/\r?\n/)) {
            const cleaned = line.replace(/\/\/.*$/, '').trim().replace(/^require\s+/, '');
            const m = cleaned.match(/^([a-z0-9.-]+\/[^\s]+)\s+(v[0-9][^\s]*)/i);
            if (m) addPkg(m[1], m[2]);
          }
        }
      } else if (ecosystem === 'rust') {
        const cargoPath = path.join(dir, 'Cargo.toml');
        if (fs.existsSync(cargoPath)) {
          manifestsFound.add(labelFor('Cargo.toml'));
          let inDepSec = false;
          for (const line of fs.readFileSync(cargoPath, 'utf8').split(/\r?\n/)) {
            const t = line.replace(/#.*$/, '').trim();
            const sec = t.match(/^\[([^\]]+)\]$/);
            if (sec) {
              inDepSec = /(?:^|\.)(?:dev-|build-)?dependencies$/i.test(sec[1].trim());
              continue;
            }
            if (inDepSec) {
              const m = t.match(/^([a-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/i);
              if (m) addPkg(m[1], m[2] || m[3] || null);
            }
          }
        }
      } else if (ecosystem === 'java') {
        const pomPath = path.join(dir, 'pom.xml');
        if (fs.existsSync(pomPath)) {
          manifestsFound.add(labelFor('pom.xml'));
          const xml = fs.readFileSync(pomPath, 'utf8');
          for (const depBlock of xml.matchAll(/<dependency>([\s\S]*?)<\/dependency>/gi)) {
            const g = depBlock[1].match(/<groupId>\s*([^<]+?)\s*<\/groupId>/i)?.[1];
            const a = depBlock[1].match(/<artifactId>\s*([^<]+?)\s*<\/artifactId>/i)?.[1];
            const v = depBlock[1].match(/<version>\s*([^<]+?)\s*<\/version>/i)?.[1] ?? null;
            if (a) addPkg(g ? `${g}:${a}` : a, v);
          }
          if (pkgMap.size === 0 && /<dependencies>/i.test(xml)) unparsedManifests.add(labelFor('pom.xml'));
        }
        for (const gf of ['build.gradle', 'build.gradle.kts']) {
          const gp = path.join(dir, gf);
          if (fs.existsSync(gp)) {
            manifestsFound.add(labelFor(gf));
            const txt = fs.readFileSync(gp, 'utf8');
            for (const m of txt.matchAll(/(?:implementation|api|runtimeOnly|testImplementation|compileOnly)\s*\(?\s*["']([^:"']+):([^:"']+)(?::([^"']+))?["']/g)) {
              addPkg(`${m[1]}:${m[2]}`, m[3] ?? null);
            }
          }
        }
      } else if (ecosystem === 'dotnet') {
        try {
          const csprojs = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.csproj'));
          for (const f of csprojs) {
            manifestsFound.add(labelFor(f));
            const xml = fs.readFileSync(path.join(dir, f), 'utf8');
            for (const m of xml.matchAll(/<PackageReference\s+[^>]*Include="([^"]+)"(?:[^>]*Version="([^"]+)")?/gi)) {
              addPkg(m[1], m[2] ?? null);
            }
          }
        } catch {
          // ignore
        }
      } else if (ecosystem === 'php') {
        const compPath = path.join(dir, 'composer.json');
        if (fs.existsSync(compPath)) {
          manifestsFound.add(labelFor('composer.json'));
          try {
            const cj = JSON.parse(fs.readFileSync(compPath, 'utf8'));
            for (const [k, v] of Object.entries<unknown>({ ...(cj.require ?? {}), ...(cj['require-dev'] ?? {}) })) {
              if (k === 'php' || k.startsWith('ext-')) continue;
              addPkg(k, typeof v === 'string' ? v : null);
            }
          } catch {
            unparsedManifests.add(labelFor('composer.json'));
          }
        }
      } else if (ecosystem === 'ruby') {
        const gemfile = path.join(dir, 'Gemfile');
        if (fs.existsSync(gemfile)) {
          manifestsFound.add(labelFor('Gemfile'));
          for (const m of fs.readFileSync(gemfile, 'utf8').matchAll(/^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm)) {
            addPkg(m[1], m[2] ?? null);
          }
        }
      } else if (ecosystem === 'elixir') {
        const mixPath = path.join(dir, 'mix.exs');
        if (fs.existsSync(mixPath)) {
          manifestsFound.add(labelFor('mix.exs'));
          for (const m of fs.readFileSync(mixPath, 'utf8').matchAll(/\{:([a-z0-9_]+)\s*,\s*"([^"]+)"/g)) {
            addPkg(m[1], m[2]);
          }
        }
      } else if (ecosystem === 'flutter') {
        const pubPath = path.join(dir, 'pubspec.yaml');
        if (fs.existsSync(pubPath)) {
          manifestsFound.add(labelFor('pubspec.yaml'));
          let inDeps = false;
          for (const line of fs.readFileSync(pubPath, 'utf8').split(/\r?\n/)) {
            if (/^(?:dev_)?dependencies:\s*$/.test(line.trim())) { inDeps = true; continue; }
            if (/^[a-z_]+:/i.test(line)) { inDeps = false; continue; }
            if (inDeps) {
              const m = line.match(/^\s{2}([a-z0-9_]+):\s*(.*)$/i);
              if (m && m[1] !== 'flutter' && m[1] !== 'sdk') addPkg(m[1], m[2].trim() || null);
            }
          }
        }
      }
    }

    return {
      packages: Array.from(pkgMap.values()),
      manifestsFound: Array.from(manifestsFound),
      unparsedManifests: Array.from(unparsedManifests),
    };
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
        else if (comp.adapterId === 'ruby') ecosystems.add('ruby');
        else if (comp.adapterId === 'elixir') ecosystems.add('elixir');
        else if (comp.adapterId === 'flutter') ecosystems.add('flutter');
      }
    }

    const componentDirs = (profile?.components ?? []).map((c) => c.relativePath);
    let knownVulnTotal: number | null = 0;

    for (const eco of ecosystems) {
      const inventory = this.extractDeclaredPackages(projectRoot, eco, componentDirs);
      const declaredPkgs = inventory.packages;

      // ANTI-FALSE-GREEN: if a manifest exists that could not be parsed cleanly, NEVER report not_applicable!
      if (declaredPkgs.length === 0 && inventory.unparsedManifests.length > 0) {
        knownVulnTotal = null;
        const msg = `Could not parse ${eco} manifest(s) (${inventory.unparsedManifests.join(', ')}); dependency coverage is incomplete.`;
        gaps.push(msg);
        scanners.push({
          scannerId: `deps-${eco}`,
          ecosystem: eco,
          status: 'incomplete',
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

      // Zero declared third-party packages in cleanly parsed manifests -> genuinely NOT_APPLICABLE!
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
          const msg = `Dependency vulnerability scan for ${eco} is unavailable in STRICT OFFLINE mode (local vulnerability cache is empty; ${declaredPkgs.length} package(s) unverified).`;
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
          declaredPkgs.some((p) => packageMatchesAdvisory(p, adv))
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
          declaredPkgs.some((p) => packageMatchesAdvisory(p, adv))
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
