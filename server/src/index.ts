import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VibeCiEngine } from './core/engine.js';
import { startLocalApiServer } from './api/router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiDistDir = path.resolve(__dirname, '..', '..', '..', 'ui', 'dist');

async function main() {
  const engine = new VibeCiEngine();
  const port = Number(process.env.VIBECI_PORT || 4177);
  const api = await startLocalApiServer({ engine, port, uiDistDir });

  console.log('');
  console.log('  ╔══════════════════════════════════════════════════════════╗');
  console.log('  ║  VibeCI — Local-First AI CI/CD Engine (127.0.0.1 only)   ║');
  console.log('  ╚══════════════════════════════════════════════════════════╝');
  console.log(`  Dashboard : ${api.url}`);
  console.log(`  Data Dir  : ${engine.db.dataDir}`);
  console.log(`  SQLite DB : ${engine.db.dbPath}`);
  console.log(`  MCP Server: node "${path.resolve(__dirname, 'mcp', 'mcpServer.js')}"`);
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
