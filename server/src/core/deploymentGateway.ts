import http from 'node:http';
import net from 'node:net';
import type { GatewayStatus } from '../types.js';
import { findFreePort } from './processManager.js';

interface ProjectGatewayInstance {
  projectId: string;
  server: http.Server;
  gatewayPort: number;
  activeUpstreamPort: number | null;
  activeReleaseId: string | null;
  activeReleaseVersion: string | null;
}

/**
 * Stable local loopback reverse proxy / deployment gateway.
 * Each project gets one stable local URL (`http://127.0.0.1:<gatewayPort>`) that routes HTTP
 * and WebSocket upgrades to the currently active release's own release-specific upstream port.
 *
 * This allows a new candidate release (e.g. V3) to start on its own port, be verified directly,
 * be switched into the gateway while V2 stays alive, and immediately roll back to V2 if post-switch
 * gateway verification fails — without ever terminating V2 prematurely.
 */
export class DeploymentGateway {
  private readonly gateways = new Map<string, ProjectGatewayInstance>();

  public async ensureGateway(projectId: string, preferredPort?: number | null): Promise<ProjectGatewayInstance> {
    const existing = this.gateways.get(projectId);
    if (existing) return existing;

    const usedGatewayPorts = new Set(Array.from(this.gateways.values()).map((g) => g.gatewayPort));
    const port = await findFreePort(preferredPort ?? 4800, usedGatewayPorts);

    const instance: ProjectGatewayInstance = {
      projectId,
      server: null as unknown as http.Server,
      gatewayPort: port,
      activeUpstreamPort: null,
      activeReleaseId: null,
      activeReleaseVersion: null,
    };

    const server = http.createServer((req, res) => {
      if (!instance.activeUpstreamPort) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'No active upstream release configured on VibeCI gateway.' }));
        return;
      }

      const upstreamReq = http.request(
        {
          hostname: '127.0.0.1',
          port: instance.activeUpstreamPort,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            host: `127.0.0.1:${instance.activeUpstreamPort}`,
            'x-forwarded-for': '127.0.0.1',
            'x-vibeci-gateway': '1',
          },
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, {
            ...upstreamRes.headers,
            'x-vibeci-active-release': instance.activeReleaseVersion ?? 'unknown',
          });
          upstreamRes.pipe(res, { end: true });
        }
      );

      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `Gateway upstream error: ${err.message}` }));
        }
      });

      req.pipe(upstreamReq, { end: true });
    });

    // Support WebSocket upgrades transparently
    server.on('upgrade', (req, clientSocket, head) => {
      if (!instance.activeUpstreamPort) {
        clientSocket.destroy();
        return;
      }
      const upstreamSocket = net.connect(instance.activeUpstreamPort, '127.0.0.1', () => {
        const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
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

    instance.server = server;
    this.gateways.set(projectId, instance);
    return instance;
  }

  public switchUpstream(
    projectId: string,
    upstreamPort: number | null,
    releaseId: string | null,
    releaseVersion: string | null
  ): void {
    const gw = this.gateways.get(projectId);
    if (!gw) throw new Error(`Gateway is not running for project ${projectId}`);
    gw.activeUpstreamPort = upstreamPort;
    gw.activeReleaseId = releaseId;
    gw.activeReleaseVersion = releaseVersion;
  }

  public getStatus(projectId: string): GatewayStatus {
    const gw = this.gateways.get(projectId);
    if (!gw) {
      return {
        projectId,
        listening: false,
        gatewayPort: null,
        gatewayUrl: null,
        activeUpstreamPort: null,
        activeReleaseId: null,
        activeReleaseVersion: null,
      };
    }
    return {
      projectId,
      listening: true,
      gatewayPort: gw.gatewayPort,
      gatewayUrl: `http://127.0.0.1:${gw.gatewayPort}`,
      activeUpstreamPort: gw.activeUpstreamPort,
      activeReleaseId: gw.activeReleaseId,
      activeReleaseVersion: gw.activeReleaseVersion,
    };
  }

  public async stopAll(): Promise<void> {
    const closing: Array<Promise<void>> = [];
    for (const gw of this.gateways.values()) {
      closing.push(new Promise<void>((resolve) => gw.server.close(() => resolve())));
    }
    this.gateways.clear();
    await Promise.allSettled(closing);
  }
}
