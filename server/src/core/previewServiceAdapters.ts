import http from 'node:http';
import crypto from 'node:crypto';
import type { PreviewCapturedEvent, PreviewServiceAdapterStatus } from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import { findFreePort } from './processManager.js';

export type SimulatedPaymentOutcome =
  | 'succeeded'
  | 'declined'
  | 'insufficient_funds'
  | 'timeout'
  | 'provider_failure';

export interface PreviewSandboxHandle {
  port: number;
  baseUrl: string;
  sandboxToken: string;
  getEvents: () => {
    payments: PreviewCapturedEvent[];
    emails: PreviewCapturedEvent[];
    sms: PreviewCapturedEvent[];
    shipments: PreviewCapturedEvent[];
    webhooks: PreviewCapturedEvent[];
  };
  resetEvents: () => void;
  simulateInboundWebhook: (params: {
    targetUrl: string;
    eventName: string;
    payload: Record<string, unknown>;
  }) => Promise<{ status: number; ok: boolean; body: string; signature: string }>;
  buildBackendServiceEnv: (storageDir: string) => Record<string, string>;
  buildFrontendServiceEnv: () => Record<string, string>;
  annotateStatuses: (statuses: PreviewServiceAdapterStatus[]) => PreviewServiceAdapterStatus[];
  stop: () => Promise<void>;
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return await new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= 512 * 1024) chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({ raw });
      }
    });
    req.on('error', () => resolve({}));
  });
}

/**
 * Starts an authenticated, session-scoped local loopback Sandbox Capture Server for a Safe Preview session.
 * - Authenticated via per-session random `X-VibeCI-Sandbox-Token` (injected ONLY into backend process; NEVER frontend JS).
 * - Supports payment simulation outcomes (`succeeded`, `declined`, `insufficient_funds`, `timeout`, `provider_failure`).
 * - Supports outbound email/SMS/shipping/webhook capture AND inbound webhook simulation into the preview app.
 */
export class PreviewServiceAdapters {
  constructor(private readonly security: SecurityEngine) {}

  public async startSandboxServer(avoidPorts: Set<number> = new Set()): Promise<PreviewSandboxHandle> {
    const port = await findFreePort(4700, avoidPorts);
    const baseUrl = `http://127.0.0.1:${port}`;
    const sandboxToken = crypto.randomBytes(20).toString('hex');
    const webhookSigningSecret = `whsec_test_${crypto.randomBytes(12).toString('hex')}`;

    const store = {
      payments: [] as PreviewCapturedEvent[],
      emails: [] as PreviewCapturedEvent[],
      sms: [] as PreviewCapturedEvent[],
      shipments: [] as PreviewCapturedEvent[],
      webhooks: [] as PreviewCapturedEvent[],
    };

    const sanitizePayload = (obj: Record<string, unknown>): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (/card_number|cvv|cvc|password|secret|token|api_key/i.test(k)) {
          out[k] = '[REDACTED]';
        } else if (typeof v === 'string') {
          out[k] = this.security.maskSecrets(v);
        } else {
          out[k] = v;
        }
      }
      return out;
    };

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', baseUrl);
      const method = (req.method ?? 'GET').toUpperCase();

      const reply = (status: number, body: unknown) => {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'X-VibeCI-Sandbox': 'true',
        });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === '/sandbox/health' && method === 'GET') {
        return reply(200, { status: 'ok', sandbox: true, authenticated: true });
      }

      // Enforce per-session sandbox authentication token on all state/capture endpoints
      const providedToken = String(req.headers['x-vibeci-sandbox-token'] || '');
      if (providedToken !== sandboxToken) {
        return reply(401, { error: 'Unauthorized: missing or invalid X-VibeCI-Sandbox-Token for this preview session.' });
      }

      if (url.pathname === '/sandbox/events' && method === 'GET') {
        return reply(200, store);
      }

      if (url.pathname === '/sandbox/reset' && method === 'POST') {
        store.payments.length = 0;
        store.emails.length = 0;
        store.sms.length = 0;
        store.shipments.length = 0;
        store.webhooks.length = 0;
        return reply(200, { ok: true });
      }

      if (url.pathname === '/sandbox/payments/charge' && method === 'POST') {
        const rawBody = await readBody(req);
        const body = sanitizePayload(rawBody);
        const outcome = (String(rawBody.simulateOutcome || 'succeeded').toLowerCase()) as SimulatedPaymentOutcome;
        const txId = `ch_test_${crypto.randomUUID().slice(0, 12)}`;
        const amount = body.amount ?? 0;
        const currency = String(body.currency ?? 'USD');

        if (outcome === 'declined' || outcome === 'insufficient_funds') {
          store.payments.push({
            id: txId,
            type: 'payment',
            timestamp: new Date().toISOString(),
            summary: `Simulated ${outcome} payment ${txId}: ${amount} ${currency} (no real charge)`,
            payload: { ...body, transactionId: txId, status: outcome, realPayment: false },
          });
          return reply(402, {
            ok: false,
            mode: 'test',
            status: outcome,
            error: outcome === 'insufficient_funds' ? 'Simulated insufficient funds' : 'Simulated card declined',
            transactionId: txId,
            realPayment: false,
          });
        }

        if (outcome === 'timeout' || outcome === 'provider_failure') {
          store.payments.push({
            id: txId,
            type: 'payment',
            timestamp: new Date().toISOString(),
            summary: `Simulated ${outcome} payment ${txId} (no real charge)`,
            payload: { ...body, transactionId: txId, status: outcome, realPayment: false },
          });
          return reply(outcome === 'timeout' ? 504 : 502, {
            ok: false,
            mode: 'test',
            status: outcome,
            error: `Simulated payment ${outcome}`,
            transactionId: txId,
            realPayment: false,
          });
        }

        store.payments.push({
          id: txId,
          type: 'payment',
          timestamp: new Date().toISOString(),
          summary: `Test payment ${txId}: ${amount} ${currency} (sandbox — no real charge)`,
          payload: { ...body, transactionId: txId, status: 'succeeded', realPayment: false },
        });
        return reply(200, {
          ok: true,
          mode: 'test',
          status: 'succeeded',
          transactionId: txId,
          amount,
          currency,
          realPayment: false,
        });
      }

      if (url.pathname === '/sandbox/email/send' && method === 'POST') {
        const body = sanitizePayload(await readBody(req));
        const msgId = `email_local_${crypto.randomUUID().slice(0, 10)}`;
        store.emails.push({
          id: msgId,
          type: 'email',
          timestamp: new Date().toISOString(),
          summary: `Captured email to ${body.to ?? 'unknown'}: "${body.subject ?? '(no subject)'}"`,
          payload: { ...body, messageId: msgId, realEmailSent: false },
        });
        return reply(200, { ok: true, mode: 'local_capture', messageId: msgId, realEmailSent: false });
      }

      if (url.pathname === '/sandbox/sms/send' && method === 'POST') {
        const body = sanitizePayload(await readBody(req));
        const smsId = `sms_local_${crypto.randomUUID().slice(0, 10)}`;
        store.sms.push({
          id: smsId,
          type: 'sms',
          timestamp: new Date().toISOString(),
          summary: `Captured SMS to ${body.to ?? 'unknown'}`,
          payload: { ...body, smsId, realSmsSent: false },
        });
        return reply(200, { ok: true, mode: 'local_capture', smsId, realSmsSent: false });
      }

      if (url.pathname === '/sandbox/shipping/create' && method === 'POST') {
        const body = sanitizePayload(await readBody(req));
        const tracking = `TEST-TRK-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        store.shipments.push({
          id: tracking,
          type: 'shipping',
          timestamp: new Date().toISOString(),
          summary: `Test shipment ${tracking} (sandbox — no real carrier dispatch)`,
          payload: { ...body, trackingNumber: tracking, realShipment: false },
        });
        return reply(200, { ok: true, mode: 'test', trackingNumber: tracking, realShipment: false });
      }

      if (url.pathname === '/sandbox/webhooks/receive' && method === 'POST') {
        const body = sanitizePayload(await readBody(req));
        const hookId = `wh_out_${crypto.randomUUID().slice(0, 10)}`;
        store.webhooks.push({
          id: hookId,
          type: 'webhook',
          timestamp: new Date().toISOString(),
          summary: `Captured outbound webhook ${body.event ?? hookId}`,
          payload: { ...body, direction: 'outbound', hookId },
        });
        return reply(200, { ok: true, mode: 'capture', hookId });
      }

      reply(404, { error: `Unknown sandbox endpoint: ${method} ${url.pathname}` });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });

    return {
      port,
      baseUrl,
      sandboxToken,
      getEvents: () => ({
        payments: [...store.payments],
        emails: [...store.emails],
        sms: [...store.sms],
        shipments: [...store.shipments],
        webhooks: [...store.webhooks],
      }),
      resetEvents: () => {
        store.payments.length = 0;
        store.emails.length = 0;
        store.sms.length = 0;
        store.shipments.length = 0;
        store.webhooks.length = 0;
      },
      simulateInboundWebhook: async ({ targetUrl, eventName, payload }) => {
        const bodyStr = JSON.stringify({ id: `evt_test_${crypto.randomUUID().slice(0, 10)}`, event: eventName, data: payload });
        const signature = `sha256=${crypto.createHmac('sha256', webhookSigningSecret).update(bodyStr).digest('hex')}`;
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-VibeCI-Webhook-Signature': signature,
            'X-VibeCI-Webhook-Event': eventName,
          },
          body: bodyStr,
        });
        const text = await res.text().catch(() => '');
        store.webhooks.push({
          id: `wh_in_${crypto.randomUUID().slice(0, 10)}`,
          type: 'webhook',
          timestamp: new Date().toISOString(),
          summary: `Simulated inbound webhook '${eventName}' -> HTTP ${res.status}`,
          payload: { direction: 'inbound', event: eventName, targetUrl, status: res.status },
        });
        return { status: res.status, ok: res.ok, body: text, signature };
      },
      buildBackendServiceEnv: (storageDir: string) => ({
        VIBECI_PREVIEW: 'true',
        NODE_ENV: 'development',
        VIBECI_SANDBOX_TOKEN: sandboxToken,
        VIBECI_WEBHOOK_SECRET: webhookSigningSecret,
        PAYMENT_MODE: 'test',
        PAYMENT_SANDBOX_URL: `${baseUrl}/sandbox/payments/charge`,
        EMAIL_MODE: 'local',
        EMAIL_CAPTURE_URL: `${baseUrl}/sandbox/email/send`,
        SMS_MODE: 'local',
        SMS_CAPTURE_URL: `${baseUrl}/sandbox/sms/send`,
        SHIPPING_MODE: 'test',
        SHIPPING_SANDBOX_URL: `${baseUrl}/sandbox/shipping/create`,
        WEBHOOK_MODE: 'capture',
        WEBHOOK_CAPTURE_URL: `${baseUrl}/sandbox/webhooks/receive`,
        STORAGE_MODE: 'temporary',
        STORAGE_DIR: storageDir,
        ANALYTICS_DISABLED: 'true',
        AUTH_MODE: 'test',
        QUEUE_MODE: 'isolated_local',
      }),
      // Frontend NEVER receives private sandbox credentials or webhook signing secrets!
      buildFrontendServiceEnv: () => ({
        VIBECI_PREVIEW: 'true',
        NODE_ENV: 'development',
        ANALYTICS_DISABLED: 'true',
      }),
      annotateStatuses: (statuses: PreviewServiceAdapterStatus[]) =>
        statuses.map((s) => {
          if (s.service === 'payment') return { ...s, endpoint: `${baseUrl}/sandbox/payments/charge`, capturedCount: store.payments.length };
          if (s.service === 'email') return { ...s, endpoint: `${baseUrl}/sandbox/email/send`, capturedCount: store.emails.length };
          if (s.service === 'sms') return { ...s, endpoint: `${baseUrl}/sandbox/sms/send`, capturedCount: store.sms.length };
          if (s.service === 'shipping') return { ...s, endpoint: `${baseUrl}/sandbox/shipping/create`, capturedCount: store.shipments.length };
          if (s.service === 'webhooks') return { ...s, endpoint: `${baseUrl}/sandbox/webhooks/receive`, capturedCount: store.webhooks.length };
          return s;
        }),
      stop: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
}
