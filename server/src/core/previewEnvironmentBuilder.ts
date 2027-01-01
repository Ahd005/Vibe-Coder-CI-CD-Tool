import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  PreviewEnvironmentManifest,
  PreviewExclusionReport,
  PreviewServiceAdapterStatus,
  Project,
  ProjectAnalysis,
} from '../types.js';
import type { SecurityEngine } from '../security/securityEngine.js';

const PREVIEW_EXCLUDE_DIRS = new Set([
  '.git',
  '.vibeci',
  'coverage',
  '.cache',
  '.vscode',
  '.idea',
  'node_modules', // handled via read-only junction/symlink or fresh install to avoid slow copies
]);

function shouldExcludeFromPreviewWorkspace(name: string): boolean {
  if (PREVIEW_EXCLUDE_DIRS.has(name)) return true;
  // NEVER copy production .env files or local secrets/keys/databases into preview workspace
  if (/^\.env(\..+)?$/i.test(name) && name.toLowerCase() !== '.env.example') return true;
  if (/\.(sqlite|sqlite3|sqlite-wal|sqlite-shm|db|pem|key|pfx|p12|crt|jks)$/i.test(name)) return true;
  if (/^(id_rsa|id_ed25519|credentials\.json|service-account.*\.json)$/i.test(name)) return true;
  return false;
}

/**
 * PreviewEnvironmentBuilder — inspects external integrations, creates an isolated temporary
 * preview workspace without mutating the developer's main project directory, and builds a
 * structured PreviewEnvironmentManifest.
 */
export class PreviewEnvironmentBuilder {
  constructor(private readonly security: SecurityEngine) {}

  /**
   * Detects external integrations (payments, email, SMS, storage, shipping, webhooks, analytics, auth, queues)
   * from package manifests, env variable references, and source code (read-only).
   */
  public detectExternalServices(projectRoot: string, analysis: ProjectAnalysis): PreviewServiceAdapterStatus[] {
    const canonicalRoot = this.security.resolveSafeProjectPath(projectRoot, '.');
    const envJoined = analysis.envReferences.join(' ').toLowerCase();

    let combinedPkgAndCode = envJoined;
    const pkgPath = path.join(canonicalRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        combinedPkgAndCode += ' ' + fs.readFileSync(pkgPath, 'utf8').toLowerCase();
      } catch {
        // ignore
      }
    }
    // Check sub-app package.json files too
    for (const sub of analysis.monorepoApps) {
      const sp = path.join(canonicalRoot, sub.relativePath, 'package.json');
      if (fs.existsSync(sp)) {
        try {
          combinedPkgAndCode += ' ' + fs.readFileSync(sp, 'utf8').toLowerCase();
        } catch {
          // ignore
        }
      }
    }
    // Scan route paths & entrypoints for integration hints
    combinedPkgAndCode += ' ' + analysis.apiRoutes.map((r) => r.path.toLowerCase()).join(' ');

    const has = (re: RegExp) => re.test(combinedPkgAndCode);

    const paymentDetected = has(/\b(stripe|paypal|razorpay|braintree|payment|checkout|charge)\b/);
    const emailDetected = has(/\b(nodemailer|sendgrid|resend|postmark|ses|smtp|email|mailgun)\b/);
    const smsDetected = has(/\b(twilio|vonage|nexmo|sms)\b/);
    const storageDetected = has(/\b(s3|aws-sdk|@aws-sdk|cloudinary|gcs|storage|multer|upload)\b/);
    const shippingDetected = has(/\b(easypost|shippo|fedex|ups|shipping|shipment)\b/);
    const webhooksDetected = has(/\b(webhook|hook_url)\b/);
    const analyticsDetected = has(/\b(segment|mixpanel|posthog|amplitude|analytics|gtag)\b/);
    const authDetected = has(/\b(auth|login|register|jwt|passport|oauth|clerk|auth0|session)\b/);
    const queueDetected = has(/\b(bull|bullmq|agenda|rabbitmq|sqs|queue|worker)\b/);

    return [
      {
        service: 'payment',
        detected: paymentDetected,
        mode: paymentDetected ? 'sandbox' : 'not_used',
        capturedCount: 0,
        note: paymentDetected
          ? 'Payment simulator active (test mode only — zero real charges).'
          : 'No payment integration detected.',
      },
      {
        service: 'email',
        detected: emailDetected,
        mode: emailDetected ? 'local_capture' : 'not_used',
        capturedCount: 0,
        note: emailDetected
          ? 'Local email capture active (outgoing emails intercepted locally — zero real emails sent).'
          : 'No email integration detected.',
      },
      {
        service: 'sms',
        detected: smsDetected,
        mode: smsDetected ? 'local_capture' : 'not_used',
        capturedCount: 0,
        note: smsDetected ? 'Local SMS simulator active (zero real SMS sent).' : 'No SMS integration detected.',
      },
      {
        service: 'storage',
        detected: storageDetected,
        mode: storageDetected ? 'temporary_local' : 'not_used',
        capturedCount: 0,
        note: storageDetected
          ? 'Isolated temporary local storage folder provisioned (deleted on stop).'
          : 'No external file storage detected.',
      },
      {
        service: 'shipping',
        detected: shippingDetected,
        mode: shippingDetected ? 'sandbox' : 'not_used',
        capturedCount: 0,
        note: shippingDetected ? 'Shipping test adapter active (zero real shipments).' : 'No shipping integration detected.',
      },
      {
        service: 'webhooks',
        detected: webhooksDetected,
        mode: webhooksDetected ? 'local_capture' : 'not_used',
        capturedCount: 0,
        note: webhooksDetected ? 'Local webhook capture server active.' : 'No outbound webhooks detected.',
      },
      {
        service: 'analytics',
        detected: analyticsDetected,
        mode: analyticsDetected ? 'blocked' : 'not_used',
        capturedCount: 0,
        note: analyticsDetected ? 'External analytics disabled in Safe Preview.' : 'No analytics integration detected.',
      },
      {
        service: 'auth',
        detected: authDetected,
        mode: authDetected ? 'test_mode' : 'not_used',
        capturedCount: 0,
        note: authDetected
          ? 'Isolated preview test authentication (test users stored only in disposable preview DB).'
          : 'No authentication flow detected.',
      },
      {
        service: 'queue',
        detected: queueDetected,
        mode: queueDetected ? 'temporary_local' : 'not_used',
        capturedCount: 0,
        note: queueDetected ? 'Isolated preview queue mode.' : 'No background job queue detected.',
      },
    ];
  }

  /**
   * Scans source files for hardcoded non-loopback production database URLs (e.g. hardcoded postgres://prod.db)
   * which env-var replacement cannot safely neutralize.
   */
  public scanHardcodedProductionUrls(projectRoot: string): Array<{ file: string; line: number; match: string }> {
    const canonicalRoot = this.security.resolveSafeProjectPath(projectRoot, '.');
    const hits: Array<{ file: string; line: number; match: string }> = [];
    const prodDbRegex = /(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/(?!(?:127\.0\.0\.1|localhost|::1)\b)[^\s'"`]+/gi;

    const walk = (dir: string, depth: number) => {
      if (depth > 4 || hits.length >= 20) return;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (PREVIEW_EXCLUDE_DIRS.has(e.name) || /^\.env/i.test(e.name)) continue;
        const full = path.join(dir, e.name);
        let st: fs.Stats;
        try { st = fs.lstatSync(full); } catch { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full, depth + 1);
        else if (st.isFile() && st.size < 180_000 && /\.(ts|tsx|js|jsx|mjs|cjs|json)$/i.test(e.name)) {
          const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
          const rel = path.relative(canonicalRoot, full).replace(/\\/g, '/');
          lines.forEach((txt, idx) => {
            if (/example|placeholder|test-db|mock/i.test(txt)) return;
            prodDbRegex.lastIndex = 0;
            const m = prodDbRegex.exec(txt);
            if (m) {
              hits.push({ file: rel, line: idx + 1, match: this.security.maskSecrets(m[0]).slice(0, 80) });
            }
          });
        }
      }
    };
    walk(canonicalRoot, 0);
    return hits;
  }

  /**
   * Copies the developer's current working tree (committed, staged, unstaged, untracked) into a
   * disposable isolated preview workspace without hard links. Produces a full PreviewExclusionReport.
   */
  public createIsolatedWorkspace(
    projectRoot: string,
    sessionDir: string
  ): { workspaceDir: string; storageDir: string; exclusionReport: PreviewExclusionReport } {
    const canonicalRoot = this.security.resolveSafeProjectPath(projectRoot, '.');
    const workspaceDir = path.join(sessionDir, 'workspace');
    const storageDir = path.join(sessionDir, 'storage');

    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true });

    let includedCount = 0;
    const excludedFiles: Array<{ path: string; reason: string }> = [];
    const suspectedSecrets: string[] = [];
    const suspectedDbFiles: string[] = [];
    const hash = crypto.createHash('sha256');

    const copyDir = (src: string, dst: string) => {
      fs.mkdirSync(dst, { recursive: true });
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const srcPath = path.join(src, entry.name);
        const dstPath = path.join(dst, entry.name);
        const rel = path.relative(canonicalRoot, srcPath).replace(/\\/g, '/');

        if (entry.name === 'node_modules') {
          try {
            const st = fs.lstatSync(srcPath);
            if (st.isDirectory() && !st.isSymbolicLink()) {
              fs.symlinkSync(srcPath, dstPath, process.platform === 'win32' ? 'junction' : 'dir');
            }
          } catch {
            // ignore
          }
          continue;
        }

        if (shouldExcludeFromPreviewWorkspace(entry.name)) {
          let reason = 'Excluded metadata/cache';
          if (/^\.env/i.test(entry.name)) {
            reason = 'Production .env file excluded';
            suspectedSecrets.push(rel);
          } else if (/\.(sqlite|sqlite3|sqlite-wal|sqlite-shm|db)$/i.test(entry.name)) {
            reason = 'Original local database file excluded';
            suspectedDbFiles.push(rel);
          } else if (/\.(pem|key|pfx|p12|crt|jks)$/i.test(entry.name) || /credentials|id_rsa|id_ed25519/i.test(entry.name)) {
            reason = 'Private key / credential file excluded';
            suspectedSecrets.push(rel);
          }
          excludedFiles.push({ path: rel, reason });
          continue;
        }

        let st: fs.Stats;
        try {
          st = fs.lstatSync(srcPath);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          excludedFiles.push({ path: rel, reason: 'Symlink skipped for boundary safety' });
          continue;
        }
        if (st.isDirectory()) copyDir(srcPath, dstPath);
        else if (st.isFile()) {
          fs.copyFileSync(srcPath, dstPath);
          includedCount++;
          hash.update(rel);
          hash.update(fs.readFileSync(srcPath));
        }
      }
    };

    copyDir(canonicalRoot, workspaceDir);
    const hardcodedProductionUrls = this.scanHardcodedProductionUrls(canonicalRoot);

    return {
      workspaceDir,
      storageDir,
      exclusionReport: {
        includedCount,
        excludedFiles,
        suspectedSecrets,
        suspectedDbFiles,
        hardcodedProductionUrls,
        snapshotChecksum: hash.digest('hex'),
      },
    };
  }

  /**
   * Safely removes a temporary preview workspace WITHOUT following junctions into the original project's `node_modules`!
   */
  public removeIsolatedWorkspace(sessionDir: string): boolean {
    if (!sessionDir || !fs.existsSync(sessionDir)) return true;

    const safeUnlinkJunctions = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        try {
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink()) {
            // Unlink symlink/junction WITHOUT touching target!
            fs.unlinkSync(full);
          } else if (st.isDirectory()) {
            safeUnlinkJunctions(full);
          }
        } catch {
          // ignore
        }
      }
    };

    try {
      safeUnlinkJunctions(sessionDir);
      fs.rmSync(sessionDir, { recursive: true, force: true });
      return !fs.existsSync(sessionDir);
    } catch {
      return false;
    }
  }

  public buildManifest(params: {
    sessionId: string;
    project: Project;
    workspaceDir: string;
    storageDir: string;
    gatewayPort: number | null;
    gatewayUrl: string | null;
    frontendPort: number | null;
    backendPort: number | null;
    sandboxPort: number | null;
    database: PreviewEnvironmentManifest['database'];
    externalServices: PreviewServiceAdapterStatus[];
    envKeysInjected: string[];
    sandboxAvailable: boolean;
  }): PreviewEnvironmentManifest {
    const allowedDestinations = ['127.0.0.1', 'localhost'];
    if (params.sandboxPort) allowedDestinations.push(`http://127.0.0.1:${params.sandboxPort}`);
    if (params.backendPort) allowedDestinations.push(`http://127.0.0.1:${params.backendPort}`);
    if (params.frontendPort) allowedDestinations.push(`http://127.0.0.1:${params.frontendPort}`);

    return {
      sessionId: params.sessionId,
      projectId: params.project.id,
      projectName: params.project.name,
      sourceRevision: params.project.gitCommit ?? 'unversioned-local',
      executionMode: params.project.executionMode,
      workspaceDir: params.workspaceDir,
      storageDir: params.storageDir,
      gatewayPort: params.gatewayPort,
      gatewayUrl: params.gatewayUrl,
      frontendPort: params.frontendPort,
      backendPort: params.backendPort,
      sandboxPort: params.sandboxPort,
      database: params.database,
      externalServices: params.externalServices,
      envKeysInjected: params.envKeysInjected,
      excludedProductionSecrets: true,
      egressPolicy:
        params.project.executionMode === 'isolated_sandbox' && params.sandboxAvailable
          ? 'sandbox_allowlist_enforced'
          : 'trusted_local_advisory',
      allowedDestinations,
      cleanupPolicy: 'auto_destroy_on_stop',
      createdAt: new Date().toISOString(),
    };
  }
}
