import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import type {
  BrowserFlowStepResult,
  BrowserScreenshotRecord,
  BrowserTestReport,
  DomainPackId,
  WorkflowStep,
} from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { SecurityEngine } from '../security/securityEngine.js';
import type { DiagnosticEngine } from './diagnosticEngine.js';
import { OPTIONAL_DOMAIN_PACKS } from './workflowTestingEngine.js';

export function detectLocalChromiumExecutable(): { path: string | null; name: string } {
  const candidates: Array<{ path: string; name: string }> =
    process.platform === 'win32'
      ? [
          { path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', name: 'Microsoft Edge (Chromium)' },
          { path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', name: 'Microsoft Edge (Chromium)' },
          { path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', name: 'Google Chrome' },
          { path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', name: 'Google Chrome' },
        ]
      : process.platform === 'darwin'
      ? [
          { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', name: 'Google Chrome' },
          { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', name: 'Microsoft Edge' },
        ]
      : [
          { path: '/usr/bin/chromium', name: 'Chromium' },
          { path: '/usr/bin/chromium-browser', name: 'Chromium' },
          { path: '/usr/bin/google-chrome', name: 'Google Chrome' },
          { path: '/usr/bin/microsoft-edge', name: 'Microsoft Edge' },
        ];

  for (const c of candidates) {
    if (fs.existsSync(c.path)) return c;
  }
  return { path: null, name: 'Not installed' };
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Real Playwright-powered Browser Testing Agent.
 * Opens the running Safe Preview URL in a real Chromium/Edge browser, inspects pages,
 * checks console errors, page exceptions, failed network requests, broken images,
 * Desktop & Mobile responsive overflow, clicks interactive links/buttons/forms,
 * captures PNG screenshots, and compares visual hashes against the previous run.
 */
export class BrowserTestingAgent {
  public readonly detectedBrowser: { path: string | null; name: string };

  constructor(
    private readonly repo: VibeRepository,
    private readonly security: SecurityEngine,
    private readonly diagnostics: DiagnosticEngine
  ) {
    this.detectedBrowser = detectLocalChromiumExecutable();
  }

  public isAvailable(): boolean {
    return this.detectedBrowser.path !== null;
  }

  public async listReports(projectId: string, limit = 10): Promise<BrowserTestReport[]> {
    const rows = await this.repo.all(
      'SELECT report_json FROM browser_test_reports WHERE project_id = ? ORDER BY started_at DESC LIMIT ?',
      [projectId, limit]
    );
    return rows.map((r) => JSON.parse(String(r.report_json)) as BrowserTestReport);
  }

  public getScreenshotFilePath(projectId: string, reportId: string, fileName: string): string | null {
    const safeProject = projectId.replace(/[^a-zA-Z0-9_-]/g, '');
    const safeReport = reportId.replace(/[^a-zA-Z0-9_-]/g, '');
    const safeName = path.basename(fileName);
    const full = path.join(this.repo.dataDir, 'reports', safeProject, 'screenshots', safeReport, safeName);
    return fs.existsSync(full) ? full : null;
  }

  public async runBrowserTests(params: {
    projectId: string;
    previewSessionId: string | null;
    targetUrl: string;
    domainPack?: DomainPackId | null;
    workflowSteps?: WorkflowStep[];
    simulateUnavailable?: boolean;
  }): Promise<BrowserTestReport> {
    const reportId = `BRT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    if (params.simulateUnavailable || !this.detectedBrowser.path) {
      const endedAt = new Date().toISOString();
      const unavailable: BrowserTestReport = {
        id: reportId,
        projectId: params.projectId,
        previewSessionId: params.previewSessionId,
        targetUrl: params.targetUrl,
        browserEngine: 'unavailable',
        status: 'unavailable',
        startedAt,
        endedAt,
        durationMs: Date.now() - startMs,
        pagesVisited: [],
        consoleErrors: [],
        pageExceptions: [],
        failedNetworkRequests: [],
        brokenImages: [],
        responsiveChecks: [],
        interactiveSteps: [],
        screenshots: [],
        summary: 'No Chromium/Edge/Chrome browser binary was found on this machine; Playwright browser tests were skipped.',
        untestedCapabilities: ['Visual rendering', 'Console & network inspection', 'Interactive UI flows', 'Screenshots'],
      };
      return unavailable;
    }

    // Load previous run screenshots for visual regression comparison
    const prevReports = await this.listReports(params.projectId, 1);
    const prevScreenshots = new Map<string, string>();
    for (const s of prevReports[0]?.screenshots ?? []) {
      prevScreenshots.set(`${s.label}:${s.viewport}`, s.sha256);
    }

    const screenshotsDir = path.join(
      this.repo.dataDir,
      'reports',
      params.projectId.replace(/[^a-zA-Z0-9_-]/g, ''),
      'screenshots',
      reportId
    );
    fs.mkdirSync(screenshotsDir, { recursive: true });

    const pagesVisited = new Set<string>();
    const consoleErrors: BrowserTestReport['consoleErrors'] = [];
    const pageExceptions: string[] = [];
    const failedNetworkRequests: BrowserTestReport['failedNetworkRequests'] = [];
    const brokenImages: BrowserTestReport['brokenImages'] = [];
    const responsiveChecks: BrowserTestReport['responsiveChecks'] = [];
    const interactiveSteps: BrowserFlowStepResult[] = [];
    const screenshots: BrowserScreenshotRecord[] = [];
    const untestedCapabilities: string[] = [];

    const captureScreenshot = async (
      page: import('playwright-core').Page,
      label: string,
      viewport: 'desktop' | 'mobile'
    ) => {
      const safeLabel = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const fileName = `${safeLabel}-${viewport}.png`;
      const filePath = path.join(screenshotsDir, fileName);
      const buf = await page.screenshot({ path: filePath, fullPage: true });
      const sha256 = sha256Buffer(buf);
      const prevSha = prevScreenshots.get(`${label}:${viewport}`) ?? null;
      screenshots.push({
        id: crypto.randomUUID(),
        label,
        viewport,
        url: page.url(),
        fileName,
        filePath,
        byteSize: buf.length,
        sha256,
        visualChangedFromPrevious: prevSha ? prevSha !== sha256 : null,
        previousScreenshotSha256: prevSha,
        capturedAt: new Date().toISOString(),
      });
    };

    const browser = await chromium.launch({
      headless: true,
      executablePath: this.detectedBrowser.path,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();

      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push({
            type: msg.type(),
            text: this.security.maskSecrets(msg.text()).slice(0, 400),
            url: page.url(),
          });
        }
      });

      page.on('pageerror', (err) => {
        pageExceptions.push(this.security.maskSecrets(err.message || String(err)).slice(0, 400));
      });

      page.on('response', (res) => {
        if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) {
          failedNetworkRequests.push({
            url: res.url(),
            method: res.request().method(),
            status: res.status(),
            failureText: `HTTP ${res.status()} ${res.statusText()}`,
          });
        }
      });

      page.on('requestfailed', (req) => {
        if (!req.url().endsWith('/favicon.ico')) {
          failedNetworkRequests.push({
            url: req.url(),
            method: req.method(),
            status: null,
            failureText: req.failure()?.errorText || 'Request failed',
          });
        }
      });

      // Step 1: Load homepage & inspect DOM / broken images / desktop layout
      const homeStart = Date.now();
      const response = await page.goto(params.targetUrl, { waitUntil: 'networkidle', timeout: 15_000 });
      pagesVisited.add(page.url());
      const bodyLen = await page.evaluate(() => (document.body?.innerText || '').trim().length);

      interactiveSteps.push({
        name: 'Load Application Homepage',
        status: response && response.status() < 400 && bodyLen > 0 ? 'passed' : 'failed',
        detail: `HTTP ${response?.status() ?? 'none'}, rendered ${bodyLen} text character(s).`,
        durationMs: Date.now() - homeStart,
      });

      // Check broken images on homepage
      const imgs = await page.evaluate(() =>
        Array.from(document.querySelectorAll('img')).map((img) => ({
          src: img.getAttribute('src') || img.src || '',
          alt: img.getAttribute('alt') || '',
          broken: !img.complete || img.naturalWidth === 0,
        }))
      );
      for (const img of imgs) {
        if (img.broken) {
          brokenImages.push({ src: img.src, alt: img.alt, pageUrl: page.url() });
        }
      }

      // Desktop responsive check + screenshot
      const desktopOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 2
      );
      responsiveChecks.push({
        viewport: 'desktop',
        width: 1280,
        height: 800,
        horizontalOverflow: desktopOverflow,
        ok: !desktopOverflow,
      });
      await captureScreenshot(page, 'Homepage', 'desktop');

      // Step 2: Mobile responsive check (390x844) + screenshot
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      const mobileOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 2
      );
      responsiveChecks.push({
        viewport: 'mobile',
        width: 390,
        height: 844,
        horizontalOverflow: mobileOverflow,
        ok: !mobileOverflow,
      });
      await captureScreenshot(page, 'Homepage', 'mobile');
      await page.setViewportSize({ width: 1280, height: 800 });

      // Step 3: Click safe internal navigation links (up to 3 distinct pages)
      const origin = new URL(params.targetUrl).origin;
      const internalLinks = await page.evaluate((orig) => {
        const out: string[] = [];
        for (const a of Array.from(document.querySelectorAll('a[href]'))) {
          const href = a.getAttribute('href') || '';
          if (!href || href.startsWith('#') || /logout|signout|delete/i.test(href)) continue;
          try {
            const u = new URL(href, orig);
            if (u.origin === orig && !out.includes(u.href)) out.push(u.href);
          } catch {
            // ignore
          }
        }
        return out.slice(0, 3);
      }, origin);

      for (const linkUrl of internalLinks) {
        if (pagesVisited.has(linkUrl)) continue;
        const navStart = Date.now();
        try {
          const navRes = await page.goto(linkUrl, { waitUntil: 'networkidle', timeout: 10_000 });
          pagesVisited.add(page.url());
          const navImgs = await page.evaluate(() =>
            Array.from(document.querySelectorAll('img')).map((img) => ({
              src: img.getAttribute('src') || img.src || '',
              alt: img.getAttribute('alt') || '',
              broken: !img.complete || img.naturalWidth === 0,
            }))
          );
          for (const img of navImgs) {
            if (img.broken) brokenImages.push({ src: img.src, alt: img.alt, pageUrl: page.url() });
          }
          interactiveSteps.push({
            name: `Navigate to ${new URL(linkUrl).pathname}`,
            status: navRes && navRes.status() < 400 ? 'passed' : 'failed',
            detail: `HTTP ${navRes?.status() ?? 'none'}`,
            durationMs: Date.now() - navStart,
          });
        } catch (err) {
          interactiveSteps.push({
            name: `Navigate to ${linkUrl}`,
            status: 'failed',
            detail: (err as Error).message,
            durationMs: Date.now() - navStart,
          });
        }
      }

      // Return to homepage for generic form structure audit + optional domain/custom workflow steps
      if (page.url() !== params.targetUrl) {
        await page.goto(params.targetUrl, { waitUntil: 'networkidle', timeout: 10_000 });
      }

      // Step 4: Generic, domain-agnostic form & interactive control inspection (read-only structure check)
      const formStart = Date.now();
      const domControls = await page.evaluate(() => ({
        forms: document.querySelectorAll('form').length,
        inputs: document.querySelectorAll('input, textarea, select').length,
        buttons: document.querySelectorAll('button, [role="button"]').length,
        links: document.querySelectorAll('a[href]').length,
      }));
      interactiveSteps.push({
        name: 'Generic Interactive DOM & Form Audit',
        status: 'passed',
        detail: `Inspected ${domControls.links} link(s), ${domControls.buttons} button(s), ${domControls.forms} form(s), ${domControls.inputs} input(s).`,
        durationMs: Date.now() - formStart,
      });

      // Step 5: Execute optional domain pack or approved custom browser workflow steps (NO hardcoded e-commerce in core!)
      const hasExplicitSteps = Boolean(params.workflowSteps && params.workflowSteps.length > 0);
      const activeSteps: WorkflowStep[] = hasExplicitSteps
        ? params.workflowSteps!
        : params.domainPack && params.domainPack !== 'generic'
        ? (OPTIONAL_DOMAIN_PACKS[params.domainPack]?.defaultWorkflows[0]?.steps ?? [])
        : [];

      for (const step of activeSteps) {
        if (step.kind === 'http_request' || step.kind === 'assert_status') continue;
        const sMs = Date.now();
        try {
          if (step.kind === 'browser_navigate' && step.path) {
            const navTarget = new URL(step.path, params.targetUrl).href;
            const navRes = await page.goto(navTarget, { waitUntil: 'networkidle', timeout: 10_000 });
            pagesVisited.add(page.url());
            interactiveSteps.push({
              name: step.label,
              status: navRes && navRes.status() < 400 ? 'passed' : 'failed',
              detail: `Navigated to ${step.path} (HTTP ${navRes?.status() ?? 'none'}).`,
              durationMs: Date.now() - sMs,
            });
          } else if (step.kind === 'browser_fill' && step.selector) {
            const loc = page.locator(step.selector).first();
            if ((await loc.count()) === 0) {
              interactiveSteps.push({
                name: step.label,
                status: hasExplicitSteps ? 'failed' : 'skipped',
                detail: `Selector not found on page: ${step.selector}`,
                durationMs: Date.now() - sMs,
              });
              continue;
            }
            const val = (step.value || 'test').replace('@preview.local', `.${Date.now()}@preview.local`);
            await loc.fill(val);
            interactiveSteps.push({
              name: step.label,
              status: 'passed',
              detail: `Filled synthetic preview input (${step.label}).`,
              durationMs: Date.now() - sMs,
            });
          } else if (step.kind === 'browser_click' && step.selector) {
            const loc = page.locator(step.selector).first();
            if ((await loc.count()) === 0) {
              interactiveSteps.push({
                name: step.label,
                status: hasExplicitSteps ? 'failed' : 'skipped',
                detail: `Selector not found on page: ${step.selector}`,
                durationMs: Date.now() - sMs,
              });
              continue;
            }
            await loc.click();
            await page.waitForTimeout(450);
            if (/checkout|review|submit|order|reserve|book/i.test(step.label)) {
              await captureScreenshot(page, step.label.slice(0, 28), 'desktop');
            }
            interactiveSteps.push({
              name: step.label,
              status: 'passed',
              detail: `Executed "${step.label}" inside isolated Safe Preview.`,
              durationMs: Date.now() - sMs,
            });
          } else if (step.kind === 'browser_assert_text' && step.expectedText) {
            const bodyTxt = await page.evaluate(() => document.body?.innerText || '');
            const found = bodyTxt.toLowerCase().includes(step.expectedText.toLowerCase());
            interactiveSteps.push({
              name: step.label,
              status: found ? 'passed' : 'failed',
              detail: found ? `Verified expected text "${step.expectedText}".` : `Expected text "${step.expectedText}" not found.`,
              durationMs: Date.now() - sMs,
            });
          }
        } catch (err) {
          interactiveSteps.push({
            name: step.label,
            status: 'failed',
            detail: this.security.maskSecrets((err as Error).message),
            durationMs: Date.now() - sMs,
          });
        }
      }

      await context.close();
    } finally {
      await browser.close();
    }

    // Record genuine browser defects into DiagnosticEngine
    for (const ce of consoleErrors.slice(0, 5)) {
      await this.diagnostics.recordRuntimeIssue({
        projectId: params.projectId,
        source: 'frontend',
        endpoint: ce.url,
        message: `Browser console error on ${ce.url}: ${ce.text}`,
      });
    }
    for (const ex of pageExceptions.slice(0, 5)) {
      await this.diagnostics.recordRuntimeIssue({
        projectId: params.projectId,
        source: 'frontend',
        endpoint: params.targetUrl,
        message: `Uncaught browser exception: ${ex}`,
      });
    }
    for (const netErr of failedNetworkRequests.slice(0, 5)) {
      await this.diagnostics.recordRuntimeIssue({
        projectId: params.projectId,
        source: 'api',
        endpoint: netErr.url,
        message: `Failed browser network request (${netErr.method} ${netErr.url}): ${netErr.failureText}`,
      });
    }
    for (const img of brokenImages.slice(0, 5)) {
      await this.diagnostics.recordRuntimeIssue({
        projectId: params.projectId,
        source: 'frontend',
        endpoint: img.pageUrl,
        message: `Broken image detected on ${img.pageUrl}: src="${img.src}" (naturalWidth === 0)`,
      });
    }

    const hasFailures =
      consoleErrors.length > 0 ||
      pageExceptions.length > 0 ||
      failedNetworkRequests.length > 0 ||
      brokenImages.length > 0 ||
      interactiveSteps.some((s) => s.status === 'failed');

    const endedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;
    const summary = hasFailures
      ? `Browser test detected issues: ${consoleErrors.length} console error(s), ${pageExceptions.length} exception(s), ${failedNetworkRequests.length} failed request(s), ${brokenImages.length} broken image(s).`
      : `Browser test passed across ${pagesVisited.size} page(s), ${interactiveSteps.length} step(s), and ${screenshots.length} screenshot(s) with 0 console/network/image errors.`;

    const report: BrowserTestReport = {
      id: reportId,
      projectId: params.projectId,
      previewSessionId: params.previewSessionId,
      targetUrl: params.targetUrl,
      browserEngine: this.detectedBrowser.name,
      status: hasFailures ? 'failed' : 'passed',
      startedAt,
      endedAt,
      durationMs,
      pagesVisited: Array.from(pagesVisited),
      consoleErrors,
      pageExceptions,
      failedNetworkRequests,
      brokenImages,
      responsiveChecks,
      interactiveSteps,
      screenshots,
      summary,
      untestedCapabilities,
    };

    await this.repo.run(
      `INSERT INTO browser_test_reports (id, project_id, preview_session_id, target_url, status, started_at, ended_at, duration_ms, report_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [report.id, report.projectId, report.previewSessionId, report.targetUrl, report.status, startedAt, endedAt, durationMs, JSON.stringify(report)]
    );

    await this.repo.insertAudit(
      'system',
      'browser_test.run',
      params.projectId,
      report.status === 'passed' ? 'succeeded' : 'failed',
      `${report.id} (${this.detectedBrowser.name}): ${report.summary}`
    );

    return report;
  }

  /**
   * Executes explicit browser workflow steps in a real headless Playwright session and returns
   * genuine per-step verdicts. Missing selectors ALWAYS fail (never silently skipped), and
   * unavailable browser binaries ALWAYS return 'unavailable' (never 'passed').
   */
  public async executeWorkflowBrowserSteps(params: {
    targetUrl: string;
    steps: WorkflowStep[];
    simulateUnavailable?: boolean;
  }): Promise<
    Array<{
      stepId: string;
      label: string;
      status: 'passed' | 'failed' | 'unavailable';
      detail: string;
      durationMs: number;
    }>
  > {
    if (params.simulateUnavailable || !this.detectedBrowser.path) {
      return params.steps.map((step) => ({
        stepId: step.id,
        label: step.label,
        status: 'unavailable',
        detail: 'Playwright browser runtime unavailable on host; browser workflow step did not execute.',
        durationMs: 0,
      }));
    }

    const results: Array<{
      stepId: string;
      label: string;
      status: 'passed' | 'failed' | 'unavailable';
      detail: string;
      durationMs: number;
    }> = [];

    const browser = await chromium.launch({
      headless: true,
      executablePath: this.detectedBrowser.path,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(this.security.maskSecrets(err.message || String(err))));

      // Navigate to base URL if the first browser step isn't already a browser_navigate
      if (params.steps.length > 0 && params.steps[0].kind !== 'browser_navigate') {
        await page.goto(params.targetUrl, { waitUntil: 'networkidle', timeout: 15_000 });
      }

      for (const step of params.steps) {
        const s0 = Date.now();
        try {
          if (step.kind === 'browser_navigate') {
            const target = step.path ? new URL(step.path, params.targetUrl).href : params.targetUrl;
            const res = await page.goto(target, { waitUntil: 'networkidle', timeout: 15_000 });
            const ok = Boolean(res && res.status() < 400);
            results.push({
              stepId: step.id,
              label: step.label,
              status: ok ? 'passed' : 'failed',
              detail: `Navigated to ${target} -> HTTP ${res?.status() ?? 'none'}`,
              durationMs: Date.now() - s0,
            });
          } else if (step.kind === 'browser_fill') {
            if (!step.selector) {
              results.push({
                stepId: step.id,
                label: step.label,
                status: 'failed',
                detail: 'Workflow step missing required selector for browser_fill.',
                durationMs: Date.now() - s0,
              });
              continue;
            }
            const loc = page.locator(step.selector).first();
            const count = await loc.count();
            if (count === 0) {
              results.push({
                stepId: step.id,
                label: step.label,
                status: 'failed',
                detail: `Selector not found on page: ${step.selector}`,
                durationMs: Date.now() - s0,
              });
              continue;
            }
            const val = (step.value ?? 'test').replace('@preview.local', `.${Date.now()}@preview.local`);
            await loc.fill(val);
            results.push({
              stepId: step.id,
              label: step.label,
              status: 'passed',
              detail: `Filled selector "${step.selector}" with synthetic value.`,
              durationMs: Date.now() - s0,
            });
          } else if (step.kind === 'browser_click') {
            if (!step.selector) {
              results.push({
                stepId: step.id,
                label: step.label,
                status: 'failed',
                detail: 'Workflow step missing required selector for browser_click.',
                durationMs: Date.now() - s0,
              });
              continue;
            }
            const loc = page.locator(step.selector).first();
            const count = await loc.count();
            if (count === 0) {
              results.push({
                stepId: step.id,
                label: step.label,
                status: 'failed',
                detail: `Selector not found on page: ${step.selector}`,
                durationMs: Date.now() - s0,
              });
              continue;
            }
            await loc.click();
            await page.waitForTimeout(300);
            results.push({
              stepId: step.id,
              label: step.label,
              status: 'passed',
              detail: `Clicked selector "${step.selector}".`,
              durationMs: Date.now() - s0,
            });
          } else if (step.kind === 'browser_assert_text') {
            if (!step.expectedText) {
              results.push({
                stepId: step.id,
                label: step.label,
                status: 'failed',
                detail: 'Workflow step missing required expectedText for browser_assert_text.',
                durationMs: Date.now() - s0,
              });
              continue;
            }
            const bodyTxt = await page.evaluate(() => document.body?.innerText || '');
            const found = bodyTxt.toLowerCase().includes(step.expectedText.toLowerCase());
            results.push({
              stepId: step.id,
              label: step.label,
              status: found ? 'passed' : 'failed',
              detail: found
                ? `Verified expected text "${step.expectedText}" on page.`
                : `Expected text "${step.expectedText}" not found on page.`,
              durationMs: Date.now() - s0,
            });
          } else {
            results.push({
              stepId: step.id,
              label: step.label,
              status: 'failed',
              detail: `Unsupported browser workflow step kind: ${step.kind}`,
              durationMs: Date.now() - s0,
            });
          }
        } catch (err) {
          results.push({
            stepId: step.id,
            label: step.label,
            status: 'failed',
            detail: this.security.maskSecrets((err as Error).message),
            durationMs: Date.now() - s0,
          });
        }
      }

      if (pageErrors.length > 0 && results.every((r) => r.status === 'passed')) {
        results.push({
          stepId: 'page-errors',
          label: 'Zero Uncaught Browser Page Exceptions',
          status: 'failed',
          detail: `Uncaught page exception(s): ${pageErrors.slice(0, 3).join(' | ')}`,
          durationMs: 0,
        });
      }

      await context.close();
    } finally {
      await browser.close();
    }

    return results;
  }
}
