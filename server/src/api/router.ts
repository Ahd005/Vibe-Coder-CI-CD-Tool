import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { VibeCiEngine } from '../core/engine.js';
import { handleMcpToolCall } from '../mcp/mcpServer.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function loadOrCreateApiToken(dataDir: string): string {
  const tokenPath = path.join(dataDir, 'vault', 'api.token');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenPath, token, { mode: 0o600 });
  return token;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Request body exceeds 2 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, maskFn?: (s: string) => string): void {
  const json = JSON.stringify(body);
  const payload = maskFn ? maskFn(json) : json;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; frame-src http://127.0.0.1:* http://localhost:* http://*.preview.localhost:*; style-src 'self' 'unsafe-inline'; connect-src 'self'",
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

export interface LocalApiServer {
  server: http.Server;
  token: string;
  csrfToken: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export async function startLocalApiServer(options: {
  engine: VibeCiEngine;
  port?: number;
  uiDistDir?: string;
}): Promise<LocalApiServer> {
  const { engine } = options;
  const requestedPort = options.port ?? Number(process.env.VIBECI_PORT || 4177);
  const token = loadOrCreateApiToken(engine.repo.dataDir);
  const csrfToken = crypto.randomBytes(20).toString('hex');
  engine.credentials.registerSecretForMasking(token);
  engine.credentials.registerSecretForMasking(csrfToken);

  const sseClients = new Set<ServerResponse>();
  const unsubscribe = engine.pipelines.subscribe((evt) => {
    const data = `data: ${engine.security.maskSecrets(JSON.stringify(evt))}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(data);
      } catch {
        sseClients.delete(client);
      }
    }
  });

  const uiDistDir = options.uiDistDir ?? path.resolve(process.cwd(), 'ui', 'dist');
  let boundPort = requestedPort;

  const isExactLocalAuthority = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false;
    const h = hostHeader.trim().toLowerCase();
    return h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;
  };

  const isAllowedLocalOrigin = (origin: string | undefined): boolean => {
    if (origin === undefined) return true;
    const o = origin.trim().toLowerCase();
    // Explicitly reject Origin: null (sandboxed iframe / file:// / cross-origin redirect attack)
    if (!o || o === 'null') return false;
    // Allow exact server origin or dedicated Vite dev origin on 127.0.0.1:5177
    return (
      o === `http://127.0.0.1:${boundPort}` ||
      o === `http://localhost:${boundPort}` ||
      o === 'http://127.0.0.1:5177' ||
      o === 'http://localhost:5177'
    );
  };

  const server = http.createServer(async (req, res) => {
    // 1. Exact Host header validation against bound authority (DNS rebinding defense)
    if (!isExactLocalAuthority(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden: invalid Host header (exact local authority required).' });
      return;
    }

    // 2. Strict Origin validation (rejects unexpected origins and Origin: null)
    const origin = req.headers.origin;
    if (!isAllowedLocalOrigin(origin)) {
      sendJson(res, 403, { error: 'Forbidden: unexpected or null Origin header.' });
      return;
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-VibeCI-Token, X-VibeCI-CSRF');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Vary', 'Origin');
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
    const pathname = url.pathname;

    // Loopback health check
    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, {
        status: 'ok',
        service: 'vibeci',
        localOnly: true,
        nodeVersion: process.version,
        sandboxAvailable: engine.processManager.sandboxAvailable,
        credentialBackend: engine.credentials.backendType,
        dbIntegrity: engine.dbIntegrity,
      });
      return;
    }

    // Same-origin local dashboard bootstrap handshake (issues auth token + per-session CSRF token)
    if (pathname === '/api/bootstrap' && method === 'GET') {
      const fetchSite = req.headers['sec-fetch-site'];
      if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        sendJson(res, 403, { error: 'Cross-site token bootstrap denied.' });
        return;
      }
      sendJson(res, 200, {
        token,
        csrfToken,
        dataDir: engine.repo.dataDir,
        mcpCommand: `node "${path.resolve(process.cwd(), 'server', 'dist', 'mcp', 'mcpServer.js')}"`,
        runtimeInfo: {
          nodeVersion: process.version,
          sandboxAvailable: engine.processManager.sandboxAvailable,
          credentialBackend: engine.credentials.backendType,
          credentialSecurityNote: engine.credentials.securityNote,
          dbIntegrity: engine.dbIntegrity,
          migrationBackupPath: engine.repo.migrationBackupPath,
        },
      });
      return;
    }

    // 3. Authenticate ALL /api/* requests + per-session CSRF validation + rate limiting
    if (pathname.startsWith('/api/')) {
      const provided = String(req.headers['x-vibeci-token'] || url.searchParams.get('token') || '');
      if (provided !== token) {
        sendJson(res, 401, { error: 'Unauthorized: missing or invalid X-VibeCI-Token.' });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        const providedCsrf = String(req.headers['x-vibeci-csrf'] || '');
        if (providedCsrf !== csrfToken) {
          sendJson(res, 403, { error: 'Forbidden: missing or invalid per-session X-VibeCI-CSRF token.' });
          return;
        }
      }

      try {
        engine.concurrency.checkThrottle('http:api', 300, 60_000);
      } catch (err) {
        sendJson(res, 429, { error: (err as Error).message });
        return;
      }

      const mask = (s: string) => engine.security.maskSecrets(s);

      try {
        if (pathname === '/api/events' && method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
          sseClients.add(res);
          req.on('close', () => sseClients.delete(res));
          return;
        }

        if (pathname === '/api/dashboard' && method === 'GET') {
          sendJson(res, 200, await engine.getDashboardSummary(), mask);
          return;
        }

        if (pathname === '/api/system/backup' && method === 'POST') {
          const backupPath = await engine.repo.backup('user');
          const integrity = await engine.repo.integrityCheck();
          await engine.repo.insertAudit('user', 'database.backup', null, 'succeeded', `Backup created at ${backupPath}; full integrity=${integrity}`);
          sendJson(res, 200, { backupPath, integrity }, mask);
          return;
        }
        if (pathname === '/api/system/adapters' && method === 'GET') {
          sendJson(
            res,
            200,
            {
              adapters: engine.adapters.listAdapters(),
              toolchains: Array.from(engine.adapters.probeToolchains().values()),
            },
            mask
          );
          return;
        }
        if (pathname === '/api/system/domain-packs' && method === 'GET') {
          sendJson(res, 200, { packs: engine.workflows.listDomainPacks() }, mask);
          return;
        }
        if (pathname === '/api/system/versions' && method === 'GET') {
          const selfTarget = {
            projectId: '__vibeci_self__',
            projectName: 'VibeCI Platform (Self)',
            repoPath: process.cwd(),
          };
          sendJson(res, 200, { overview: await engine.versions.getVersionOverview(selfTarget) }, mask);
          return;
        }
        if (pathname === '/api/system/versions/checkpoint' && method === 'POST') {
          const body = await readJsonBody(req);
          const selfTarget = {
            projectId: '__vibeci_self__',
            projectName: 'VibeCI Platform (Self)',
            repoPath: process.cwd(),
          };
          const checkpoint = await engine.versions.createRecoveryCheckpoint(selfTarget, {
            reason: body.reason ? String(body.reason) : 'Manual VibeCI self checkpoint',
            actor: 'user',
            stashDirtyWork: false,
          });
          sendJson(res, 200, { checkpoint }, mask);
          return;
        }
        if (pathname === '/api/system/versions/verify' && method === 'POST') {
          const body = await readJsonBody(req);
          const verification = await engine.versions.verifyCommitInWorktree(
            process.cwd(),
            String(body.targetRef ?? 'stable'),
            {
              runTests: body.runTests !== false,
              verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
              allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
              actor: 'user',
              projectId: null,
            }
          );
          sendJson(res, 200, { verification }, mask);
          return;
        }
        if (pathname === '/api/system/versions/switch' && method === 'POST') {
          const body = await readJsonBody(req);
          const selfTarget = {
            projectId: '__vibeci_self__',
            projectName: 'VibeCI Platform (Self)',
            repoPath: process.cwd(),
          };
          const result = await engine.concurrency.withProjectLock('__vibeci_self__', 'deployment', () =>
            engine.versions.switchVersion(selfTarget, {
              destination: (String(body.destination ?? 'stable') as 'stable' | 'current' | 'commit'),
              commitHash: body.commitHash ? String(body.commitHash) : undefined,
              expectedCommit: body.expectedCommit ? String(body.expectedCommit) : undefined,
              approvedByUser: Boolean(body.approvedByUser),
              reason: body.reason ? String(body.reason) : undefined,
              verifyBeforeSwitch: body.verifyBeforeSwitch !== false,
              runTests: body.runTests !== false,
              verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
              allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
              emergencyRecoveryOverride: Boolean(body.emergencyRecoveryOverride),
              actor: 'user',
            })
          );
          sendJson(res, 200, result, mask);
          return;
        }
        if (pathname === '/api/system/versions/promote-stable' && method === 'POST') {
          const body = await readJsonBody(req);
          const selfTarget = {
            projectId: '__vibeci_self__',
            projectName: 'VibeCI Platform (Self)',
            repoPath: process.cwd(),
          };
          const result = await engine.concurrency.withProjectLock('__vibeci_self__', 'deployment', () =>
            engine.versions.promoteToStable(selfTarget, {
              sourceRef: body.sourceRef ? String(body.sourceRef) : undefined,
              approvedByUser: Boolean(body.approvedByUser),
              reason: body.reason ? String(body.reason) : undefined,
              runTests: body.runTests !== false,
              verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
              allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
              actor: 'user',
            })
          );
          sendJson(res, 200, result, mask);
          return;
        }
        if (pathname === '/api/system/versions/undo' && method === 'POST') {
          const body = await readJsonBody(req);
          const selfTarget = {
            projectId: '__vibeci_self__',
            projectName: 'VibeCI Platform (Self)',
            repoPath: process.cwd(),
          };
          const result = await engine.concurrency.withProjectLock('__vibeci_self__', 'deployment', () =>
            engine.versions.undoLastSwitch(selfTarget, {
              approvedByUser: Boolean(body.approvedByUser),
              verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
              allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
              emergencyRecoveryOverride: Boolean(body.emergencyRecoveryOverride),
              actor: 'user',
            })
          );
          sendJson(res, 200, result, mask);
          return;
        }
        if (pathname === '/api/security/vuln-cache' && method === 'POST') {
          const body = await readJsonBody(req);
          await engine.securityScanner.updateLocalCache(
            String(body.ecosystem ?? 'npm'),
            Array.isArray(body.advisories) ? (body.advisories as never) : [],
            body.updatedAt ? String(body.updatedAt) : undefined
          );
          sendJson(res, 200, { ok: true }, mask);
          return;
        }

        if (pathname === '/api/projects' && method === 'GET') {
          sendJson(res, 200, { projects: await engine.projects.listProjects() }, mask);
          return;
        }
        if (pathname === '/api/projects/connect-local' && method === 'POST') {
          const body = await readJsonBody(req);
          const project = await engine.projects.connectLocalProject({
            localPath: String(body.localPath ?? ''),
            name: body.name ? String(body.name) : undefined,
            frontendSubdir: body.frontendSubdir ? String(body.frontendSubdir) : undefined,
            backendSubdir: body.backendSubdir ? String(body.backendSubdir) : undefined,
            executionMode: body.executionMode ? (String(body.executionMode) as never) : undefined,
          });
          sendJson(res, 200, { project }, mask);
          return;
        }
        if (pathname === '/api/projects/connect-github' && method === 'POST') {
          const body = await readJsonBody(req);
          const project = await engine.projects.connectGithubRepository({
            repoUrl: String(body.repoUrl ?? ''),
            branch: body.branch ? String(body.branch) : undefined,
            name: body.name ? String(body.name) : undefined,
          });
          sendJson(res, 200, { project }, mask);
          return;
        }

        const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)(?:\/(.*))?$/);
        if (projectMatch) {
          const projectId = decodeURIComponent(projectMatch[1]);
          const sub = projectMatch[2] || '';

          if (sub === '' && method === 'GET') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            return sendJson(res, 200, { project: p }, mask);
          }
          if (sub === '' && method === 'DELETE') {
            await engine.projects.deleteProject(projectId);
            return sendJson(res, 200, { ok: true });
          }
          if (sub === 'config' && method === 'PUT') {
            const body = await readJsonBody(req);
            const config = await engine.projects.updateConfiguration(projectId, {
              executionMode: body.executionMode ? (String(body.executionMode) as never) : undefined,
              networkMode: body.networkMode ? (String(body.networkMode) as never) : undefined,
              trustedScriptsApproved:
                body.trustedScriptsApproved !== undefined ? Boolean(body.trustedScriptsApproved) : undefined,
              disposableTestDbConfirmed:
                body.disposableTestDbConfirmed !== undefined ? Boolean(body.disposableTestDbConfirmed) : undefined,
              deploymentPort:
                body.deploymentPort !== undefined ? (body.deploymentPort ? Number(body.deploymentPort) : null) : undefined,
            });
            return sendJson(res, 200, { config }, mask);
          }
          if (sub === 'profile' && method === 'GET') {
            const profile = await engine.projects.getApplicationProfile(projectId);
            return sendJson(res, 200, { profile }, mask);
          }
          if (sub === 'profile' && method === 'PUT') {
            const body = await readJsonBody(req);
            const profile = await engine.projects.saveApplicationProfile(projectId, body as never);
            return sendJson(res, 200, { profile }, mask);
          }
          if (sub === 'pipeline/plan' && method === 'GET') {
            const p = await engine.projects.reanalyseProject(projectId);
            const plan = engine.pipelines.planner.plan({
              project: p,
              analysis: p.analysis!,
              networkMode: p.config?.networkMode ?? 'local',
              sandboxAvailable: engine.processManager.sandboxAvailable,
            });
            return sendJson(res, 200, { plan }, mask);
          }
          if (sub === 'databases' && method === 'GET') {
            const p = await engine.projects.reanalyseProject(projectId);
            const evalRes = engine.previews.dbIsolation.evaluateIsolation(p, p.analysis!, engine.processManager.sandboxAvailable);
            const activeSessions = engine.previews.getActiveDatabaseSessions(projectId);
            return sendJson(
              res,
              200,
              {
                databases: p.analysis?.profile?.databases ?? [],
                isolation: evalRes,
                sessions: activeSessions.length > 0 ? activeSessions : evalRes.sessions,
              },
              mask
            );
          }
          if (sub === 'databases/configure' && method === 'POST') {
            const body = await readJsonBody(req);
            const engineName = String(body.engine ?? '').trim().toLowerCase();
            const testUrl = String(body.testDatabaseUrl ?? '').trim();
            if (!engineName || !testUrl) {
              return sendJson(res, 400, { error: 'Both engine and testDatabaseUrl are required.' });
            }
            const stored = engine.credentials.storeSecret(testUrl, { storageMode: 'os_vault' });
            const cfg = await engine.projects.updateConfiguration(projectId, {
              databaseRefs: { [engineName]: stored.ref },
              disposableTestDbConfirmed:
                body.disposableTestDbConfirmed !== undefined ? Boolean(body.disposableTestDbConfirmed) : undefined,
            });
            return sendJson(res, 200, { config: cfg, storedRef: stored.ref }, mask);
          }
          if (sub === 'workflows' && method === 'GET') {
            return sendJson(
              res,
              200,
              {
                workflows: await engine.workflows.listWorkflows(projectId),
                runs: await engine.workflows.listWorkflowRuns(projectId),
                packs: engine.workflows.listDomainPacks(),
              },
              mask
            );
          }
          if (sub === 'workflows' && method === 'POST') {
            const body = await readJsonBody(req);
            const wf = await engine.workflows.saveWorkflow(projectId, body as never);
            return sendJson(res, 200, { workflow: wf }, mask);
          }
          if (sub === 'workflows/install-pack' && method === 'POST') {
            const body = await readJsonBody(req);
            const workflows = await engine.workflows.installDomainPack(
              projectId,
              String(body.packId ?? 'generic') as never,
              Boolean(body.approveImmediately)
            );
            return sendJson(res, 200, { workflows }, mask);
          }
          if (sub === 'workflows/propose' && method === 'POST') {
            const body = await readJsonBody(req);
            const workflow = await engine.workflows.proposeWorkflowFromNaturalLanguage(
              projectId,
              String(body.instruction ?? ''),
              (body.domainPack as never) || 'generic'
            );
            return sendJson(res, 200, { workflow }, mask);
          }
          const wfApproveMatch = sub.match(/^workflows\/([^/]+)\/approve$/);
          if (wfApproveMatch && method === 'POST') {
            const body = await readJsonBody(req);
            const workflow = await engine.workflows.approveWorkflow(
              projectId,
              decodeURIComponent(wfApproveMatch[1]),
              body.approved !== false
            );
            return sendJson(res, 200, { workflow }, mask);
          }
          const wfRunMatch = sub.match(/^workflows\/([^/]+)\/run$/);
          if (wfRunMatch && method === 'POST') {
            const wfId = decodeURIComponent(wfRunMatch[1]);
            const list = await engine.workflows.listWorkflows(projectId);
            const wf = list.find((w) => w.id === wfId);
            if (!wf) return sendJson(res, 404, { error: 'Workflow not found' });
            const pv = await engine.previews.inspectPreview(projectId);
            const result = await engine.workflows.runWorkflow({
              projectId,
              workflow: wf,
              targetBaseUrl: pv.running ? (pv.previewUrl ?? pv.frontendUrl ?? null) : null,
            });
            return sendJson(res, 200, { result }, mask);
          }
          if (sub === 'security/scan-universal' && method === 'POST') {
            const body = await readJsonBody(req);
            const p = await engine.projects.reanalyseProject(projectId);
            const report = await engine.securityScanner.scanProject({
              projectRoot: p.localPath,
              analysis: p.analysis!,
              networkMode: (body.networkMode as never) || p.config?.networkMode || 'local',
            });
            return sendJson(res, 200, { report }, mask);
          }
          if (sub === 'analyse' && method === 'POST') {
            const p = await engine.projects.reanalyseProject(projectId);
            return sendJson(res, 200, { project: p }, mask);
          }
          if (sub === 'pipeline/runs' && method === 'GET') {
            return sendJson(res, 200, { runs: await engine.pipelines.listRuns(projectId) }, mask);
          }
          if (sub === 'pipeline/run' && method === 'POST') {
            const body = await readJsonBody(req);
            const run = await engine.concurrency.withProjectLock(projectId, 'pipeline', () =>
              engine.pipelines.runPipeline({
                projectId,
                trigger: 'manual',
                approveInstall: Boolean(body.approveInstall),
                stageFilter: Array.isArray(body.stageFilter) ? (body.stageFilter as never) : undefined,
                networkMode: body.networkMode ? (String(body.networkMode) as never) : undefined,
              })
            );
            return sendJson(res, 200, { run }, mask);
          }
          if (sub === 'quality/readiness' && method === 'GET') {
            const readiness = await engine.qualityAgent.getProjectHealthReadiness(projectId);
            return sendJson(res, 200, { readiness }, mask);
          }
          if (sub === 'quality/runs' && method === 'GET') {
            const runs = await engine.qualityAgent.listRuns(projectId);
            return sendJson(res, 200, { runs }, mask);
          }
          if (sub === 'quality/test-my-app' && method === 'POST') {
            const body = await readJsonBody(req);
            const run = await engine.concurrency.withProjectLock(projectId, 'pipeline', () =>
              engine.qualityAgent.runTestMyApplication({
                projectId,
                approveInstall: Boolean(body.approveInstall),
                networkMode: body.networkMode ? (String(body.networkMode) as never) : undefined,
                domainPack: body.domainPack !== undefined ? (body.domainPack as never) : undefined,
                simulateBrowserUnavailable: Boolean(body.simulateBrowserUnavailable),
              })
            );
            return sendJson(res, 200, { run }, mask);
          }
          if (sub === 'browser-tests/reports' && method === 'GET') {
            const reports = await engine.browserAgent.listReports(projectId);
            return sendJson(res, 200, { reports }, mask);
          }
          if (sub === 'browser-tests/run' && method === 'POST') {
            const pv = await engine.previews.inspectPreview(projectId);
            if (!pv.running || !pv.previewUrl) {
              return sendJson(res, 400, { error: 'Start Safe Preview first before running browser tests.' });
            }
            const report = await engine.browserAgent.runBrowserTests({
              projectId,
              previewSessionId: pv.sessionId ?? null,
              targetUrl: pv.previewUrl,
            });
            return sendJson(res, 200, { report }, mask);
          }
          const shotMatch = sub.match(/^browser-tests\/([^/]+)\/screenshots\/([^/]+)$/);
          if (shotMatch && method === 'GET') {
            const filePath = engine.browserAgent.getScreenshotFilePath(
              projectId,
              decodeURIComponent(shotMatch[1]),
              decodeURIComponent(shotMatch[2])
            );
            if (!filePath) return sendJson(res, 404, { error: 'Screenshot not found' });
            res.writeHead(200, {
              'Content-Type': 'image/png',
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'no-store',
            });
            fs.createReadStream(filePath).pipe(res);
            return;
          }
          if (sub === 'preview/readiness' && method === 'GET') {
            const readiness = await engine.previews.getReadiness(projectId);
            return sendJson(res, 200, { readiness }, mask);
          }
          if (sub === 'preview/start' && method === 'POST') {
            const health = await engine.previews.startPreview(projectId);
            return sendJson(res, 200, { preview: health }, mask);
          }
          if (sub === 'preview/restart' && method === 'POST') {
            const health = await engine.previews.startPreview(projectId);
            return sendJson(res, 200, { preview: health }, mask);
          }
          if (sub === 'preview/reset-data' && method === 'POST') {
            const health = await engine.previews.resetTestData(projectId);
            return sendJson(res, 200, { preview: health }, mask);
          }
          if (sub === 'preview/stop' && method === 'POST') {
            const cleanup = await engine.previews.stopPreview(projectId);
            return sendJson(res, 200, { ok: true, cleanup }, mask);
          }
          if (sub === 'preview/health' && method === 'GET') {
            const health = await engine.previews.inspectPreview(projectId);
            return sendJson(res, 200, { preview: health }, mask);
          }
          if (sub === 'preview/inspector' && method === 'GET') {
            const page = url.searchParams.get('page') ? Number(url.searchParams.get('page')) : undefined;
            const pageSize = url.searchParams.get('pageSize') ? Number(url.searchParams.get('pageSize')) : undefined;
            const search = url.searchParams.get('q') ?? undefined;
            const inspector = await engine.previews.inspectPreviewData(projectId, { page, pageSize, search });
            return sendJson(res, 200, { inspector }, mask);
          }
          if (sub === 'preview/simulate-webhook' && method === 'POST') {
            const body = await readJsonBody(req);
            const result = await engine.previews.simulateInboundWebhook({
              projectId,
              webhookPath: String(body.webhookPath ?? '/webhooks/test'),
              eventName: String(body.eventName ?? 'payment.succeeded'),
              payload: (body.payload as Record<string, unknown>) ?? {},
            });
            return sendJson(res, 200, result, mask);
          }
          if (sub === 'preview/egress-check' && method === 'POST') {
            const body = await readJsonBody(req);
            const p = await engine.projects.getProject(projectId);
            const health = await engine.previews.inspectPreview(projectId);
            const mode = (body.executionMode as never) || p?.executionMode || 'trusted_local';
            const allowed = health.manifest?.allowedDestinations ?? ['127.0.0.1', 'localhost'];
            const verdict = engine.previews.safetyGuard.validateEgressDestination({
              targetUrl: String(body.targetUrl ?? ''),
              allowedDestinations: allowed,
              executionMode: mode,
            });
            return sendJson(res, 200, verdict, mask);
          }
          if (sub === 'issues' && method === 'GET') {
            const project = await engine.projects.getProject(projectId);
            const fws = project?.analysis?.frameworks ?? [];
            const issues = await engine.diagnostics.listIssues(projectId, false, fws);
            const repairPrompt = engine.ai.buildCopyableRepairPrompt(project?.name ?? 'Project', issues, fws);
            return sendJson(res, 200, { issues, repairPrompt }, mask);
          }
          if (sub === 'ai/diagnose' && method === 'POST') {
            const project = await engine.projects.getProject(projectId);
            const issues = await engine.diagnostics.listIssues(projectId, true, project?.analysis?.frameworks ?? []);
            const diagnosis = await engine.ai.generateAiDiagnosis(projectId, issues);
            return sendJson(res, 200, { diagnosis }, mask);
          }
          if (sub === 'fixes' && method === 'GET') {
            return sendJson(res, 200, { fixes: await engine.ai.listFixProposals(projectId) }, mask);
          }
          if (sub === 'fixes/propose' && method === 'POST') {
            const body = await readJsonBody(req);
            const fix = await engine.ai.proposeFix({
              projectId,
              issueId: body.issueId ? String(body.issueId) : null,
              source: (body.source as 'ai' | 'mcp' | 'heuristic') || 'ai',
              title: String(body.title ?? ''),
              explanation: String(body.explanation ?? ''),
              filePath: String(body.filePath ?? ''),
              searchBlock: String(body.searchBlock ?? ''),
              replaceBlock: String(body.replaceBlock ?? ''),
            });
            return sendJson(res, 200, { fix }, mask);
          }
          if (sub === 'deployment/review' && method === 'GET') {
            const version = url.searchParams.get('version') ?? undefined;
            const review = await engine.deployments.buildDeploymentReview(projectId, version);
            return sendJson(res, 200, { review }, mask);
          }
          if (sub === 'deployment/diff' && method === 'GET') {
            const file = url.searchParams.get('file') ?? undefined;
            const diff = await engine.deployments.getExplicitGitDiff(projectId, file);
            return sendJson(res, 200, { diff }, mask);
          }
          if (sub === 'deployment/execute' && method === 'POST') {
            const body = await readJsonBody(req);
            const result = await engine.concurrency.withProjectLock(projectId, 'deployment', () =>
              engine.deployments.executeLocalDeployment({
                projectId,
                approvedByUser: Boolean(body.approvedByUser),
                version: body.version ? String(body.version) : undefined,
                target: body.target ? String(body.target) : undefined,
              })
            );
            return sendJson(res, 200, result, mask);
          }
          if (sub === 'deployments' && method === 'GET') {
            return sendJson(res, 200, await engine.deployments.getDeploymentMemory(projectId), mask);
          }
          if (sub === 'deployments/compare' && method === 'GET') {
            const from = url.searchParams.get('from') ?? '';
            const to = url.searchParams.get('to') ?? '';
            const comparison = await engine.deployments.compareReleases(from, to);
            return sendJson(res, 200, { comparison }, mask);
          }
          if (sub === 'versions' && method === 'GET') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const overview = await engine.versions.getVersionOverview({
              projectId: p.id,
              projectName: p.name,
              repoPath: p.localPath,
            });
            return sendJson(res, 200, { overview }, mask);
          }
          if (sub === 'versions/init' && method === 'POST') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const body = await readJsonBody(req);
            const result = await engine.concurrency.withProjectLock(projectId, 'deployment', () =>
              engine.versions.initializeTwoState(
                { projectId: p.id, projectName: p.name, repoPath: p.localPath },
                {
                  stableCommit: String(body.stableCommit ?? 'HEAD'),
                  stableBranch: body.stableBranch ? String(body.stableBranch) : 'stable',
                  currentBranch: body.currentBranch ? String(body.currentBranch) : undefined,
                  verifyBeforePin: body.verifyBeforePin !== false,
                  runTests: body.runTests !== false,
                  verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
                  allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
                  approvedByUser: Boolean(body.approvedByUser),
                  allowOverwriteExistingStable: Boolean(body.allowOverwriteExistingStable),
                  actor: 'user',
                }
              )
            );
            return sendJson(res, 200, result, mask);
          }
          if (sub === 'versions/checkpoint' && method === 'POST') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const body = await readJsonBody(req);
            const checkpoint = await engine.versions.createRecoveryCheckpoint(
              { projectId: p.id, projectName: p.name, repoPath: p.localPath },
              { reason: body.reason ? String(body.reason) : 'Manual developer checkpoint', actor: 'user', stashDirtyWork: false }
            );
            return sendJson(res, 200, { checkpoint }, mask);
          }
          if (sub === 'versions/verify' && method === 'POST') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const body = await readJsonBody(req);
            const verification = await engine.versions.verifyCommitInWorktree(
              p.localPath,
              String(body.targetRef ?? 'HEAD'),
              {
                runTests: body.runTests !== false,
                verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
                allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
                actor: 'user',
                projectId: p.id,
              }
            );
            return sendJson(res, 200, { verification }, mask);
          }
          if (sub === 'versions/switch' && method === 'POST') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const body = await readJsonBody(req);
            const result = await engine.concurrency.withProjectLock(projectId, 'deployment', () =>
              engine.versions.switchVersion(
                { projectId: p.id, projectName: p.name, repoPath: p.localPath },
                {
                  destination: (String(body.destination ?? 'stable') as 'stable' | 'current' | 'commit'),
                  commitHash: body.commitHash ? String(body.commitHash) : undefined,
                  expectedCommit: body.expectedCommit ? String(body.expectedCommit) : undefined,
                  approvedByUser: Boolean(body.approvedByUser),
                  reason: body.reason ? String(body.reason) : undefined,
                  verifyBeforeSwitch: body.verifyBeforeSwitch !== false,
                  runTests: body.runTests !== false,
                  verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
                  allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
                  emergencyRecoveryOverride: Boolean(body.emergencyRecoveryOverride),
                  actor: 'user',
                }
              )
            );
            return sendJson(res, 200, result, mask);
          }
          if (sub === 'versions/promote-stable' && method === 'POST') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const body = await readJsonBody(req);
            const result = await engine.concurrency.withProjectLock(projectId, 'deployment', () =>
              engine.versions.promoteToStable(
                { projectId: p.id, projectName: p.name, repoPath: p.localPath },
                {
                  sourceRef: body.sourceRef ? String(body.sourceRef) : undefined,
                  approvedByUser: Boolean(body.approvedByUser),
                  reason: body.reason ? String(body.reason) : undefined,
                  runTests: body.runTests !== false,
                  verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
                  allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
                  actor: 'user',
                }
              )
            );
            return sendJson(res, 200, result, mask);
          }
          if (sub === 'versions/undo' && method === 'POST') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const body = await readJsonBody(req);
            const result = await engine.concurrency.withProjectLock(projectId, 'deployment', () =>
              engine.versions.undoLastSwitch(
                { projectId: p.id, projectName: p.name, repoPath: p.localPath },
                {
                  approvedByUser: Boolean(body.approvedByUser),
                  verificationMode: body.verificationMode ? (String(body.verificationMode) as never) : 'isolated_sandbox',
                  allowTrustedLocalVerification: Boolean(body.allowTrustedLocalVerification),
                  emergencyRecoveryOverride: Boolean(body.emergencyRecoveryOverride),
                  actor: 'user',
                }
              )
            );
            return sendJson(res, 200, result, mask);
          }
          if (sub === 'rollback' && method === 'POST') {
            const body = await readJsonBody(req);
            const result = await engine.concurrency.withProjectLock(projectId, 'rollback', () =>
              engine.rollbacks.rollbackToRelease({
                projectId,
                targetReleaseId: body.targetReleaseId ? String(body.targetReleaseId) : undefined,
                approvedByUser: Boolean(body.approvedByUser),
                acknowledgeDatabaseNotRolledBack: Boolean(body.acknowledgeDatabaseNotRolledBack),
              })
            );
            return sendJson(res, 200, result, mask);
          }
          if (sub === 'security/scan' && method === 'POST') {
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const findings = engine.security.scanProjectSecrets(p.localPath);
            await engine.repo.insertAudit('user', 'security.scan', projectId, 'succeeded', `Secret scan found ${findings.length} finding(s)`);
            return sendJson(res, 200, { findings }, mask);
          }
          if (sub.startsWith('report/') && method === 'GET') {
            const format = sub.replace('report/', '');
            const p = await engine.projects.getProject(projectId);
            if (!p) return sendJson(res, 404, { error: 'Project not found' });
            const fws = p.analysis?.frameworks ?? [];
            const issues = await engine.diagnostics.listIssues(projectId, false, fws);
            const mem = await engine.deployments.getDeploymentMemory(projectId);
            const reportData = {
              generatedAt: new Date().toISOString(),
              project: p,
              latestRun: (await engine.pipelines.listRuns(projectId, 1))[0] ?? null,
              previewHealth: await engine.previews.inspectPreview(projectId),
              issues,
              deploymentMemory: mem,
              aiRecommendations: engine.ai.buildCopyableRepairPrompt(p.name, issues, fws),
            };
            if (format === 'json') {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              return res.end(engine.reports.generateJson(reportData));
            }
            if (format === 'markdown' || format === 'md') {
              res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
              return res.end(engine.reports.generateMarkdown(reportData));
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(engine.reports.generateHtml(reportData));
          }
        }

        const cancelMatch = pathname.match(/^\/api\/pipeline\/runs\/([^/]+)\/cancel$/);
        if (cancelMatch && method === 'POST') {
          await engine.pipelines.cancelRun(decodeURIComponent(cancelMatch[1]));
          return sendJson(res, 200, { ok: true });
        }

        const fixActionMatch = pathname.match(/^\/api\/fixes\/([^/]+)\/(apply|revert|reject)$/);
        if (fixActionMatch && method === 'POST') {
          const proposalId = decodeURIComponent(fixActionMatch[1]);
          const action = fixActionMatch[2];
          if (action === 'reject') {
            await engine.ai.rejectFixProposal(proposalId);
            return sendJson(res, 200, { ok: true });
          }
          const body = await readJsonBody(req);
          if (action === 'revert') {
            const reverted = await engine.ai.revertFixProposal({
              proposalId,
              approvedByUser: Boolean(body.approvedByUser),
            });
            return sendJson(res, 200, { proposal: reverted }, mask);
          }
          const resApply = await engine.ai.applyFixProposal({
            proposalId,
            approvedByUser: Boolean(body.approvedByUser),
            rerunValidation: body.rerunValidation !== false,
          });
          return sendJson(res, 200, resApply, mask);
        }

        const relHealthMatch = pathname.match(/^\/api\/releases\/([^/]+)\/health$/);
        if (relHealthMatch && method === 'GET') {
          const h = await engine.deployments.checkReleaseHealth(decodeURIComponent(relHealthMatch[1]));
          return sendJson(res, 200, h, mask);
        }

        if (pathname === '/api/ai/configs' && method === 'GET') {
          return sendJson(res, 200, { configs: await engine.ai.listConfigs() }, mask);
        }
        if (pathname === '/api/ai/configs' && method === 'POST') {
          const body = await readJsonBody(req);
          const cfg = await engine.ai.saveConfig({
            id: body.id ? String(body.id) : undefined,
            provider: (body.provider as never) || 'ollama',
            model: String(body.model ?? 'llama3.2'),
            endpoint: String(body.endpoint ?? 'http://127.0.0.1:11434'),
            apiKey: body.apiKey ? String(body.apiKey) : undefined,
            storageMode: body.storageMode === 'session_only' ? 'session_only' : 'os_vault',
            allowCodeSnippets: Boolean(body.allowCodeSnippets),
            allowLogs: body.allowLogs !== false,
            isActive: body.isActive !== false,
          });
          return sendJson(res, 200, { config: cfg }, mask);
        }
        if (pathname === '/api/ai/test' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await engine.ai.testConnection(
            body.configId ? String(body.configId) : undefined,
            body.provider
              ? {
                  provider: body.provider as never,
                  model: body.model ? String(body.model) : undefined,
                  endpoint: body.endpoint ? String(body.endpoint) : undefined,
                  apiKey: body.apiKey ? String(body.apiKey) : undefined,
                }
              : undefined
          );
          return sendJson(res, 200, result, mask);
        }

        if (pathname === '/api/mcp/call' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await handleMcpToolCall(
            engine,
            String(body.toolName ?? ''),
            (body.arguments as Record<string, unknown>) ?? {}
          );
          return sendJson(res, 200, { result }, mask);
        }

        if (pathname === '/api/audit-logs' && method === 'GET') {
          return sendJson(res, 200, { logs: await engine.getAuditLogs(120) }, mask);
        }

        sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
      } catch (err) {
        const msg = engine.security.maskSecrets((err as Error).message || 'Internal error');
        const status =
          msg.startsWith('Permission denied') || msg.startsWith('Security violation')
            ? 403
            : msg.startsWith('Concurrency conflict') || msg.startsWith('Patch conflict')
            ? 409
            : msg.startsWith('Throttled')
            ? 429
            : 400;
        sendJson(res, status, { error: msg });
      }
      return;
    }

    // Serve static React dashboard UI from ui/dist with CSP headers
    if (fs.existsSync(uiDistDir)) {
      const requested = pathname === '/' ? '/index.html' : pathname;
      const safeRel = path.normalize(requested).replace(/^(\.\.[/\\])+/, '');
      let filePath = path.join(uiDistDir, safeRel);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(uiDistDir, 'index.html');
      }
      if (fs.existsSync(filePath)) {
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'SAMEORIGIN',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; frame-src http://127.0.0.1:* http://localhost:* http://*.preview.localhost:*; style-src 'self' 'unsafe-inline'; connect-src 'self'",
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('VibeCI local engine is running. Build the UI with `npm run build:ui` to access the web dashboard.');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

  return {
    server,
    token,
    csrfToken,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    close: async () => {
      unsubscribe();
      for (const c of sseClients) c.end();
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
