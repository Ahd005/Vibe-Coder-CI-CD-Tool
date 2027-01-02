#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VibeCiEngine } from './core/engine.js';
import { startLocalApiServer } from './api/router.js';
import { startStdioMcpServer } from './mcp/mcpServer.js';
import type { DomainPackId, NetworkMode } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..', '..');
const uiDistDir = path.join(pkgRoot, 'ui', 'dist');

function getVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));
    return String(pkg.version || '1.0.0');
  } catch {
    return '1.0.0';
  }
}

function assertNodeRuntime(): void {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 22) {
    console.error(`[VibeCI] Node.js 22+ is required (detected ${process.version}). Install Node.js LTS from https://nodejs.org/`);
    process.exit(1);
  }
}

function printHelp(): void {
  console.log(`
VibeCI v${getVersion()} — Local-First AI CI/CD & Safe Preview CLI

Usage:
  vibeci [start] [path]         Start local dashboard (127.0.0.1:4177) & connect [path] (default: current folder)
  vibeci analyse [path]         Read-only discovery: Architecture, Stack, Components, Databases & Support Matrix
  vibeci check [path]           Run Build, Tests, Local Security Scan, Safe Preview & Browser/API verification
  vibeci preview [path]         Launch isolated Safe Preview & print verified localhost URL (Ctrl+C to clean up)
  vibeci security [path]        Run local secret, static config, and ecosystem dependency vulnerability scan
  vibeci mcp                    Start the stdio MCP server for Antigravity, Cursor, Claude Code, or Windsurf

Options:
  --port <number>               Dashboard port (default: 4177)
  --offline                     Strict offline mode (zero outbound registry/network calls)
  --approve-install             Approve missing dependency installation during check
  --pack <domain>               Run optional domain pack (generic|ecommerce|crm|booking|education|inventory|erp|saas)
  -v, --version                 Print VibeCI version
  -h, --help                    Show this help message

Zero VibeCI source files are ever copied into your project.
`);
}

function parseArgs(argv: string[]) {
  const flags = new Set<string>();
  const kv = new Map<string, string>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '--pack') {
      if (argv[i + 1]) {
        kv.set(a, argv[i + 1]);
        i++;
      }
    } else if (a.startsWith('-')) {
      flags.add(a);
    } else {
      positionals.push(a);
    }
  }
  return { flags, kv, positionals };
}

function looksLikeProjectDir(dir: string): boolean {
  return [
    'package.json',
    'pyproject.toml',
    'requirements.txt',
    'go.mod',
    'Cargo.toml',
    'index.html',
    'pom.xml',
    'composer.json',
    'Gemfile',
    'storefront',
    'server',
    'frontend',
    'backend',
  ].some((f) => fs.existsSync(path.join(dir, f)));
}

async function main(): Promise<void> {
  assertNodeRuntime();
  const { flags, kv, positionals } = parseArgs(process.argv.slice(2));

  if (flags.has('-h') || flags.has('--help')) {
    printHelp();
    return;
  }
  if (flags.has('-v') || flags.has('--version')) {
    console.log(getVersion());
    return;
  }

  const knownCmds = new Set(['start', 'analyse', 'analyze', 'check', 'preview', 'security', 'mcp']);
  const first = positionals[0];
  const cmd = first && knownCmds.has(first) ? first : 'start';
  const targetArg = first && knownCmds.has(first) ? positionals[1] : positionals[0];
  const targetDir = path.resolve(targetArg || process.cwd());
  const networkMode: NetworkMode = flags.has('--offline') ? 'strict_offline' : 'local';

  if (cmd === 'mcp') {
    await startStdioMcpServer();
    return;
  }

  const engine = await VibeCiEngine.create();

  if (cmd === 'start') {
    let connectedName: string | null = null;
    if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory() && looksLikeProjectDir(targetDir)) {
      try {
        const proj = await engine.projects.connectLocalProject({ localPath: targetDir });
        connectedName = proj.name;
      } catch {
        // leave dashboard ready to connect manually
      }
    }

    const port = Number(kv.get('--port') || process.env.VIBECI_PORT || 4177);
    const api = await startLocalApiServer({ engine, port, uiDistDir });

    console.log('');
    console.log(`  VibeCI v${getVersion()} — Local-First AI CI/CD Engine (127.0.0.1 only)`);
    console.log(`  Dashboard  : ${api.url}`);
    if (connectedName) console.log(`  Project    : ${connectedName} (${targetDir})`);
    console.log(`  Data Dir   : ${engine.repo.dataDir} (SQLite integrity=${engine.dbIntegrity})`);
    console.log(`  Vault      : ${engine.credentials.backendType}`);
    console.log(`  MCP        : vibeci mcp`);
    console.log('');

    const shutdown = async () => {
      console.log('\n[VibeCI] Shutting down cleanly...');
      await api.close();
      await engine.shutdown();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  try {
    const project = await engine.projects.connectLocalProject({ localPath: targetDir });

    if (cmd === 'analyse' || cmd === 'analyze') {
      const profile = project.analysis?.profile;
      console.log(`\nProject      : ${project.name} (${project.localPath})`);
      console.log(`Architecture : ${profile?.architecture.primary ?? 'unknown'}`);
      console.log(`Domain hint  : ${profile?.businessDomain.primary ?? 'generic'} (optional)`);
      console.log(`Languages    : ${profile?.languages.join(', ') || 'none'}`);
      console.log(`Frameworks   : ${profile?.frameworks.join(', ') || 'none'}`);
      console.log(`Databases    : ${project.analysis?.databases.join(', ') || 'none'}`);
      console.log(`Components   :`);
      for (const c of profile?.components ?? []) {
        console.log(`  - ${c.name} [${c.kind}] adapter=${c.adapterId} status=${c.supportStatus} runtime=${c.runtime ?? 'missing'}`);
      }
      if (project.analysis?.missingConfigurations.length) {
        console.log(`Advisories   :`);
        for (const m of project.analysis.missingConfigurations) {
          console.log(`  - [${m.severity}] ${m.item}: ${m.recommendation}`);
        }
      }
      console.log('');
      await engine.shutdown();
      process.exit(0);
    }

    if (cmd === 'security') {
      const report = await engine.securityScanner.scanProject({
        projectRoot: project.localPath,
        analysis: project.analysis!,
        networkMode,
      });
      console.log(`\nSecurity Scan (${report.networkMode}) — ${report.overallStatus.toUpperCase()} (coverage: ${report.coverageStatus})`);
      for (const sc of report.scanners) {
        console.log(`  [${sc.status.toUpperCase()}] ${sc.scannerId} (${sc.ecosystem}, cache=${sc.cacheFreshness}): ${sc.summary}`);
      }
      if (report.gaps.length) {
        console.log(`Gaps:`);
        for (const g of report.gaps) console.log(`  - ${g}`);
      }
      console.log('');
      await engine.shutdown();
      process.exit(report.overallStatus === 'failed' ? 1 : 0);
    }

    if (cmd === 'preview') {
      const pv = await engine.previews.startPreview(project.id);
      console.log('');
      console.log(`  Safe Preview running (isolated data, production untouched):`);
      console.log(`  Preview URL : ${pv.previewUrl ?? pv.frontendUrl}`);
      console.log(`  Health URL  : ${pv.healthEndpoint}`);
      console.log(`  Database    : ${pv.databaseStatus} (${pv.databaseNote})`);
      console.log('  Press Ctrl+C to stop and clean up temporary preview files.\n');
      const stop = async () => {
        console.log('\n[VibeCI] Stopping preview & cleaning isolated workspace...');
        await engine.previews.stopPreview(project.id);
        await engine.shutdown();
        process.exit(0);
      };
      process.on('SIGINT', () => void stop());
      process.on('SIGTERM', () => void stop());
      return;
    }

    if (cmd === 'check') {
      const pack = kv.get('--pack') as DomainPackId | undefined;
      const run = await engine.qualityAgent.runTestMyApplication({
        projectId: project.id,
        approveInstall: flags.has('--approve-install'),
        networkMode,
        domainPack: pack,
      });

      console.log(`\nVibeCI Check — ${project.name}`);
      console.log(`Overall Result : ${run.status.toUpperCase()}`);
      console.log(`Summary        : ${run.plainLanguageSummary}`);
      if (run.verificationBreakdown) {
        console.log('Breakdown      :');
        for (const [k, v] of Object.entries(run.verificationBreakdown)) {
          console.log(`  - ${k.padEnd(15)} : ${v}`);
        }
      }
      if (run.previewUrl) console.log(`Preview URL    : ${run.previewUrl}`);
      if (run.untestedWorkflows.length > 0) {
        console.log('Not tested     :');
        for (const u of run.untestedWorkflows) console.log(`  - ${u}`);
      }
      console.log(`Next step      : ${run.nextRecommendedAction}\n`);

      if (run.previewRunning) {
        await engine.previews.stopPreview(project.id);
      }
      await engine.shutdown();
      process.exit(run.status === 'failed' || run.status === 'issues_found' ? 1 : 0);
    }
  } catch (err) {
    console.error(`[VibeCI] Error: ${(err as Error).message}`);
    await engine.shutdown();
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[VibeCI] Fatal error:', err);
  process.exit(1);
});
