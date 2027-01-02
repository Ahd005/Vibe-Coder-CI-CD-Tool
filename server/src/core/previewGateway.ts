import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import type { PreviewRoutingManifest } from '../types.js';
import { findFreePort } from './processManager.js';

export interface PreviewGatewayHandle {
  port: number;
  gatewayHost: string;
  previewUrl: string;
  routingManifest: PreviewRoutingManifest;
  frontendPort: number | null;
  backendPort: number | null;
  updateUpstreams: (frontendPort: number | null, backendPort: number | null) => void;
  stop: () => Promise<void>;
}

const DEFAULT_BACKEND_PREFIXES = ['/api/', '/api', '/graphql', '/auth/', '/webhooks/', '/health', '/sse/'];

/**
 * Strips any `Domain=...` attribute from `Set-Cookie` headers so preview cookies remain
 * strictly host-only and cannot leak across parent domains or VibeCI management hosts.
 */
function enforceHostOnlyCookies(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { ...headers };
  const rawSetCookie = headers['set-cookie'];
  if (Array.isArray(rawSetCookie) && rawSetCookie.length > 0) {
    out['set-cookie'] = rawSetCookie.map((cookie) =>
      cookie
        .split(';')
        .map((part) => part.trim())
        .filter((part) => !/^domain\s*=/i.test(part))
        .join('; ')
    );
  }
  return out;
}

async function resolveSessionPreviewHost(sessionId: string): Promise<string> {
  const shortId = sessionId.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase() || 'session';
  const candidate = `${shortId}.preview.localhost`;
  try {
    const res = await dns.lookup(candidate);
    if (res.address === '127.0.0.1' || res.address === '::1') {
      return candidate;
    }
  } catch {
    // Fallback to localhost (still distinct host from VibeCI management at 127.0.0.1)
  }
  return 'localhost';
}

/**
 * Dedicated local loopback Preview Gateway (completely separate from DeploymentGateway!).
 * - Exposes a session-unique `http://<shortId>.preview.localhost:<port>` URL when supported by OS DNS
 *   (or `http://localhost:<port>` fallback), keeping cookies strictly host-isolated from VibeCI at `127.0.0.1`.
 * - Enforces exact session Host header validation (DNS rebinding protection).
 * - Strips unsafe `Domain=` attributes from `Set-Cookie` headers (host-only preview cookies).
 * - Uses a configurable `PreviewRoutingManifest` supporting `/api/*`, `/api/v1/*`, `/graphql`, `/auth/*`,
 *   `/webhooks/*`, `/health`, `/sse/*`, WebSocket upgrades, SSE streaming, redirects, and SPA/static assets.
 * - Proxies ONLY to registered local preview upstreams (no arbitrary URL SSRF).
 */
export class PreviewGateway {
  public async start(params: {
    sessionId: string;
    frontendPort: number | null;
    backendPort: number | null;
    extraBackendPrefixes?: string[];
    serviceRoutes?: Array<{ prefix: string; port: number; serviceName: string }>;
    preferredPort?: number;
    avoidPorts?: Set<number>;
  }): Promise<PreviewGatewayHandle> {
    const port = await findFreePort(params.preferredPort ?? 4200, params.avoidPorts ?? new Set());
    const gatewayHost = await resolveSessionPreviewHost(params.sessionId);
    const previewUrl = `http://${gatewayHost}:${port}`;

    let curFrontend = params.frontendPort;
    let curBackend = params.backendPort;

    const backendPrefixes = Array.from(
      new Set([...DEFAULT_BACKEND_PREFIXES, ...(params.extraBackendPrefixes ?? [])])
    );
    const sortedServiceRoutes = [...(params.serviceRoutes ?? [])].sort(
      (a, b) => b.prefix.length - a.prefix.length
    );

    const routingManifest: PreviewRoutingManifest = {
      gatewayHost,
      gatewayPort: port,
      gatewayUrl: previewUrl,
      backendPrefixes,
      frontendPort: curFrontend,
      backendPort: curBackend,
      serviceRoutes: sortedServiceRoutes,
      hostOnlyCookiesEnforced: true,
    };

    const isAllowedPreviewHost = (hostHeader: string | undefined): boolean => {
      if (!hostHeader) return false;
      const h = hostHeader.trim().toLowerCase();
      return (
        h === `${gatewayHost}:${port}` ||
        h === `localhost:${port}` ||
        h === `127.0.0.1:${port}`
      );
    };

    const resolveTargetPort = (reqUrl: string | undefined): number | null => {
      const p = (reqUrl ?? '/').split('?')[0];
      for (const sr of sortedServiceRoutes) {
        const cleanPref = sr.prefix.endsWith('/') ? sr.prefix.slice(0, -1) : sr.prefix;
        if (cleanPref && (p === cleanPref || p.startsWith(`${cleanPref}/`))) {
          return sr.port;
        }
      }
      if (curBackend && curFrontend && curBackend !== curFrontend) {
        for (const pref of backendPrefixes) {
          if (p === pref || (pref.endsWith('/') && p.startsWith(pref)) || p.startsWith(`${pref}/`)) {
            return curBackend;
          }
        }
        return curFrontend;
      }
      return curFrontend ?? curBackend;
    };

    const server = http.createServer((req, res) => {
      if (!isAllowedPreviewHost(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Forbidden: invalid preview Host header.' }));
        return;
      }

      const targetPort = resolveTargetPort(req.url);
      if (!targetPort) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Safe Preview upstream is not ready.' }));
        return;
      }

      const upstreamReq = http.request(
        {
          hostname: '127.0.0.1',
          port: targetPort,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            host: `127.0.0.1:${targetPort}`,
            'x-forwarded-host': `${gatewayHost}:${port}`,
            'x-forwarded-proto': 'http',
            'x-vibeci-preview': 'true',
          },
        },
        (upstreamRes) => {
          const safeHeaders = enforceHostOnlyCookies(upstreamRes.headers);
          safeHeaders['x-vibeci-preview-mode'] = 'LOCAL PREVIEW - ISOLATED DATA - NO PRODUCTION EFFECTS';
          safeHeaders['x-vibeci-preview-session'] = params.sessionId.slice(0, 8);
          res.writeHead(upstreamRes.statusCode ?? 502, safeHeaders);
          // Flush headers immediately for SSE / streaming responses
          if (typeof res.flushHeaders === 'function') res.flushHeaders();
          upstreamRes.pipe(res, { end: true });
        }
      );

      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `Preview gateway upstream error: ${err.message}` }));
        }
      });

      req.pipe(upstreamReq, { end: true });
    });

    // Transparent WebSocket upgrade support
    server.on('upgrade', (req, clientSocket, head) => {
      if (!isAllowedPreviewHost(req.headers.host)) {
        clientSocket.destroy();
        return;
      }
      const targetPort = resolveTargetPort(req.url);
      if (!targetPort) {
        clientSocket.destroy();
        return;
      }
      const upstreamSocket = net.connect(targetPort, '127.0.0.1', () => {
        const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });

    return {
      port,
      gatewayHost,
      previewUrl,
      routingManifest,
      get frontendPort() {
        return curFrontend;
      },
      get backendPort() {
        return curBackend;
      },
      updateUpstreams: (f, b) => {
        curFrontend = f;
        curBackend = b;
        routingManifest.frontendPort = f;
        routingManifest.backendPort = b;
      },
      stop: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
}
