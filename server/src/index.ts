import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VibeCiEngine } from './core/engine.js';
import { startLocalApiServer } from './api/router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiDistDir = path.resolve(__dirname, '..', '..', '..', 'ui', 'dist');

function assertNodeRuntimeCompatibility(): void {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 22) {
    console.error(
      `[VibeCI] Unsupported Node.js version (${process.version}). VibeCI requires Node.js 22+ (Node.js 26 Active LTS recommended) for built-in node:sqlite.`
    );
    console.error('[VibeCI] Install Node.js 26 LTS from https://nodejs.org/ and retry.');
    process.exit(1);
  }
}

async function main() {
  assertNodeRuntimeCompatibility();
  const engine = await VibeCiEngine.create();
  const port = Number(process.env.VIBECI_PORT || 4177);
  const api = await startLocalApiServer({ engine, port, uiDistDir });

  console.log('');
  console.log('  ╔══════════════════════════════════════════════════════════╗');
  console.log('  ║  VibeCI — Local-First AI CI/CD Engine (127.0.0.1 only)   ║');
  console.log('  ╚══════════════════════════════════════════════════════════╝');
  console.log(`  Dashboard  : ${api.url}`);
  console.log(`  Node.js    : ${process.version}`);
  console.log(`  SQLite DB  : ${engine.repo.dbPath} (worker-isolated, integrity=${engine.dbIntegrity})`);
  console.log(`  Vault      : ${engine.credentials.backendType}`);
  console.log(`  Sandbox    : ${engine.processManager.sandboxAvailable ? 'Docker detected' : 'Not installed (Trusted Local Mode only)'}`);
  console.log(`  MCP Server : node "${path.resolve(__dirname, 'mcp', 'mcpServer.js')}"`);
  if (engine.startupRecoverySummary.length > 0) {
    console.log(`  Recovery   : ${engine.startupRecoverySummary.join(' | ')}`);
  }
  console.log('');

  const shutdown = async () => {
    console.log('\n[VibeCI] Shutting down cleanly...');
    await api.close();
    await engine.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[VibeCI] Fatal startup error:', err);
  process.exit(1);
});
