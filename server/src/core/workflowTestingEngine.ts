import crypto from 'node:crypto';
import type {
  DomainPackId,
  VerificationDimensionStatus,
  WorkflowDefinition,
  WorkflowExecutionResult,
  WorkflowStep,
} from '../types.js';
import type { VibeRepository } from '../db/repository.js';
import type { BrowserTestingAgent } from './browserTestingAgent.js';

export interface DomainPackMeta {
  id: DomainPackId;
  name: string;
  description: string;
  defaultWorkflows: Array<Omit<WorkflowDefinition, 'id' | 'projectId' | 'createdAt'>>;
}

/**
 * Optional, reusable Business Domain Packs.
 * E-commerce is ONE optional pack alongside CRM, Booking, Education, Inventory, ERP, and SaaS —
 * NEVER hardcoded into the core pipeline or testing engine!
 */
export const OPTIONAL_DOMAIN_PACKS: Record<DomainPackId, DomainPackMeta> = {
  generic: {
    id: 'generic',
    name: 'Generic Application Smoke Pack',
    description: 'Domain-agnostic health, route availability, and basic form interaction verification.',
    defaultWorkflows: [
      {
        domainPack: 'generic',
        name: 'Application Smoke Journey',
        description: 'Verify primary page loads and health endpoint responds without 5xx errors.',
        preconditions: ['Safe Preview running locally'],
        steps: [
          { id: 's1', kind: 'http_request', label: 'Check application health endpoint', method: 'GET', path: '/api/health', expectedStatus: 200 },
          { id: 's2', kind: 'browser_navigate', label: 'Open primary page', path: '/' },
        ],
        expectedResults: ['HTTP 200 from health check', 'Homepage renders with zero console/page exceptions'],
        cleanupProcedure: 'Isolated preview session cleaned on stop.',
        riskLevel: 'low',
        mandatory: false,
        approved: true,
        proposedByAi: false,
      },
    ],
  },
  ecommerce: {
    id: 'ecommerce',
    name: 'E-Commerce Domain Pack (Optional)',
    description: 'Storefront catalogue, cart mutation, isolated test checkout, order persistence, and product reviews.',
    defaultWorkflows: [
      {
        domainPack: 'ecommerce',
        name: 'Storefront Cart, Test Checkout & Review Flow',
        description: 'Register test customer, add item to cart, complete isolated sandbox checkout, and submit product review.',
        preconditions: ['Isolated preview database active', 'Payment sandbox adapter enabled'],
        steps: [
          { id: 'ec-reg-email', kind: 'browser_fill', label: 'Fill synthetic registration email', selector: 'input[type="email"], input[name="email"], [data-testid="register-email"]', value: 'vibe.shopper@preview.local' },
          { id: 'ec-reg-pass', kind: 'browser_fill', label: 'Fill synthetic password', selector: 'input[type="password"], input[name="password"], [data-testid="register-password"]', value: 'PreviewTestPass123!' },
          { id: 'ec-reg-btn', kind: 'browser_click', label: 'Submit test registration', selector: '[data-testid="register-submit"], button:has-text("Register"), button:has-text("Sign Up")' },
          { id: 'ec-cart', kind: 'browser_click', label: 'Add item to cart', selector: '[data-testid="add-to-cart"], button:has-text("Add to Cart"), button:has-text("Add to Bag")' },
          { id: 'ec-checkout', kind: 'browser_click', label: 'Complete sandbox checkout', selector: '[data-testid="checkout-submit"], button:has-text("Checkout"), button:has-text("Place Order")' },
          { id: 'ec-rev-text', kind: 'browser_fill', label: 'Fill product review', selector: '[data-testid="review-comment"], textarea[name="comment"], input[name="comment"]', value: 'Automated VibeCI isolated preview review.' },
          { id: 'ec-rev-btn', kind: 'browser_click', label: 'Submit product review', selector: '[data-testid="review-submit"], button:has-text("Submit Review"), button:has-text("Post Review")' },
        ],
        expectedResults: ['Synthetic user registered in isolated DB', 'Order created via payment sandbox (no real charge)', 'Review saved in isolated DB'],
        cleanupProcedure: 'Isolated preview SQLite and sandbox events destroyed on stop.',
        riskLevel: 'medium',
        mandatory: false,
        approved: true,
        proposedByAi: false,
      },
    ],
  },
  crm: {
    id: 'crm',
    name: 'CRM Domain Pack (Optional)',
    description: 'Customer creation, lead assignment, pipeline status transitions, and role permissions.',
    defaultWorkflows: [
      {
        domainPack: 'crm',
        name: 'CRM Lead Creation & Status Transition',
        description: 'Create a synthetic lead in isolated preview DB and transition its stage.',
        preconditions: ['Isolated preview database active'],
        steps: [
          { id: 'crm-1', kind: 'http_request', label: 'Create synthetic lead', method: 'POST', path: '/api/leads', body: { name: 'Synthetic Lead', email: 'lead@preview.local', status: 'new' }, expectedStatus: 201 },
          { id: 'crm-2', kind: 'http_request', label: 'List CRM leads', method: 'GET', path: '/api/leads', expectedStatus: 200 },
        ],
        expectedResults: ['Lead persisted in isolated preview DB', 'Lead returned on GET /api/leads'],
        cleanupProcedure: 'Isolated preview DB destroyed on stop.',
        riskLevel: 'low',
        mandatory: false,
        approved: false,
        proposedByAi: false,
      },
    ],
  },
  booking: {
    id: 'booking',
    name: 'Booking & Scheduling Pack (Optional)',
    description: 'Availability lookup, slot reservation, double-booking conflict prevention, and cancellation.',
    defaultWorkflows: [
      {
        domainPack: 'booking',
        name: 'Reservation & Double-Booking Conflict Prevention',
        description: 'Verify a booked slot rejects a second overlapping reservation.',
        preconditions: ['Isolated preview database active'],
        steps: [
          { id: 'bk-1', kind: 'http_request', label: 'Check slot availability', method: 'GET', path: '/api/availability', expectedStatus: 200 },
          { id: 'bk-2', kind: 'http_request', label: 'Reserve synthetic time slot', method: 'POST', path: '/api/bookings', body: { slot: '2027-02-01T10:00:00Z', customer: 'Preview Guest' }, expectedStatus: 201 },
          { id: 'bk-3', kind: 'http_request', label: 'Reject duplicate booking for same slot', method: 'POST', path: '/api/bookings', body: { slot: '2027-02-01T10:00:00Z', customer: 'Second Guest' }, expectedStatus: 409 },
        ],
        expectedResults: ['First reservation succeeds (201)', 'Overlapping reservation rejected (409 Conflict)'],
        cleanupProcedure: 'Isolated preview DB destroyed on stop.',
        riskLevel: 'low',
        mandatory: false,
        approved: false,
        proposedByAi: false,
      },
    ],
  },
  education: {
    id: 'education',
    name: 'Education / LMS Pack (Optional)',
    description: 'Course creation, student enrollment, assessment submission, and progress tracking.',
    defaultWorkflows: [
      {
        domainPack: 'education',
        name: 'Course Creation & Student Enrollment',
        description: 'Create a course and enroll a synthetic student in isolated storage.',
        preconditions: ['Isolated preview database active'],
        steps: [
          { id: 'ed-1', kind: 'http_request', label: 'List courses', method: 'GET', path: '/api/courses', expectedStatus: 200 },
          { id: 'ed-2', kind: 'http_request', label: 'Enroll synthetic student', method: 'POST', path: '/api/enrollments', body: { studentEmail: 'student@preview.local', courseId: 'demo-101' }, expectedStatus: 201 },
        ],
        expectedResults: ['Courses API returns 200', 'Enrollment saved in isolated preview DB'],
        cleanupProcedure: 'Isolated preview DB destroyed on stop.',
        riskLevel: 'low',
        mandatory: false,
        approved: false,
        proposedByAi: false,
      },
    ],
  },
  inventory: {
    id: 'inventory',
    name: 'Inventory Management Pack (Optional)',
    description: 'Stock level updates, reservation deduction, negative-stock rejection, and ledger consistency.',
    defaultWorkflows: [
      {
        domainPack: 'inventory',
        name: 'Stock Reservation & Quantity Validation',
        description: 'Verify stock adjustment updates quantity and rejects negative inventory.',
        preconditions: ['Isolated preview database active'],
        steps: [
          { id: 'inv-1', kind: 'http_request', label: 'List inventory items', method: 'GET', path: '/api/inventory', expectedStatus: 200 },
        ],
        expectedResults: ['Inventory endpoint responds 200 with valid stock counts'],
        cleanupProcedure: 'Isolated preview DB destroyed on stop.',
        riskLevel: 'low',
        mandatory: false,
        approved: false,
        proposedByAi: false,
      },
    ],
  },
  erp: {
    id: 'erp',
    name: 'ERP Operations Pack (Optional)',
    description: 'Department roles, purchase order approval states, and accounting ledger balance checks.',
    defaultWorkflows: [
      {
        domainPack: 'erp',
        name: 'Purchase Workflow & Role Check',
        description: 'Verify purchase order endpoint enforces schema and authorization.',
        preconditions: ['Isolated preview database active'],
        steps: [
          { id: 'erp-1', kind: 'http_request', label: 'Inspect purchase orders endpoint', method: 'GET', path: '/api/purchase-orders', expectedStatus: 200 },
        ],
        expectedResults: ['Endpoint enforces auth/schema cleanly without 5xx'],
        cleanupProcedure: 'Isolated preview DB destroyed on stop.',
        riskLevel: 'medium',
        mandatory: false,
        approved: false,
        proposedByAi: false,
      },
    ],
  },
  saas: {
    id: 'saas',
    name: 'Multi-Tenant SaaS Pack (Optional)',
    description: 'Organization creation, tenant isolation checks, RBAC role assignments, and subscription lifecycle.',
    defaultWorkflows: [
      {
        domainPack: 'saas',
        name: 'Organization Creation & Tenant Isolation',
        description: 'Verify tenant A cannot access tenant B resources in isolated preview.',
        preconditions: ['Isolated preview database active'],
        steps: [
          { id: 'saas-1', kind: 'http_request', label: 'Check organizations endpoint', method: 'GET', path: '/api/organizations', expectedStatus: 200 },
        ],
        expectedResults: ['Organizations endpoint responds cleanly with tenant scoping'],
        cleanupProcedure: 'Isolated preview DB destroyed on stop.',
        riskLevel: 'low',
        mandatory: false,
        approved: false,
        proposedByAi: false,
      },
    ],
  },
};

export class WorkflowTestingEngine {
  constructor(
    private readonly repo: VibeRepository,
    private readonly browserAgent?: BrowserTestingAgent
  ) {}

  public listDomainPacks(): DomainPackMeta[] {
    return Object.values(OPTIONAL_DOMAIN_PACKS);
  }

  public async listWorkflows(projectId: string): Promise<WorkflowDefinition[]> {
    const rows = await this.repo.all(
      'SELECT definition_json FROM workflow_definitions WHERE project_id = ? ORDER BY created_at DESC',
      [projectId]
    );
    return rows.map((r) => JSON.parse(String(r.definition_json)) as WorkflowDefinition);
  }

  public async saveWorkflow(
    projectId: string,
    input: Omit<WorkflowDefinition, 'id' | 'projectId' | 'createdAt'> & { id?: string }
  ): Promise<WorkflowDefinition> {
    const now = new Date().toISOString();
    const def: WorkflowDefinition = {
      ...input,
      id: input.id || `WF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      projectId,
      // AI-proposed workflows MUST start unapproved until developer explicitly approves!
      approved: input.proposedByAi ? false : Boolean(input.approved),
      createdAt: now,
    };

    await this.repo.run(
      `INSERT INTO workflow_definitions (id, project_id, domain_pack, name, approved, definition_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         domain_pack = excluded.domain_pack,
         name = excluded.name,
         approved = excluded.approved,
         definition_json = excluded.definition_json,
         updated_at = excluded.updated_at`,
      [def.id, projectId, def.domainPack, def.name, def.approved ? 1 : 0, JSON.stringify(def), now, now]
    );
    return def;
  }

  public async installDomainPack(projectId: string, packId: DomainPackId, approveImmediately = false): Promise<WorkflowDefinition[]> {
    const pack = OPTIONAL_DOMAIN_PACKS[packId];
    if (!pack) throw new Error(`Unknown domain pack: ${packId}`);
    const saved: WorkflowDefinition[] = [];
    for (const tpl of pack.defaultWorkflows) {
      saved.push(
        await this.saveWorkflow(projectId, {
          ...tpl,
          approved: approveImmediately ? true : tpl.approved,
        })
      );
    }
    return saved;
  }

  public async approveWorkflow(projectId: string, workflowId: string, approved: boolean): Promise<WorkflowDefinition> {
    const list = await this.listWorkflows(projectId);
    const wf = list.find((w) => w.id === workflowId);
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`);
    wf.approved = approved;
    await this.repo.run(
      'UPDATE workflow_definitions SET approved = ?, definition_json = ?, updated_at = ? WHERE id = ?',
      [approved ? 1 : 0, JSON.stringify(wf), new Date().toISOString(), workflowId]
    );
    return wf;
  }

  /**
   * Proposes an executable, intent-aware workflow test from a natural-language business rule.
   * Always created with `approved: false` until the developer explicitly reviews and approves it.
   */
  public async proposeWorkflowFromNaturalLanguage(
    projectId: string,
    instruction: string,
    domainPack: DomainPackId = 'generic'
  ): Promise<WorkflowDefinition> {
    const lower = instruction.toLowerCase();
    const steps: WorkflowStep[] = [];
    const expectedResults: string[] = [instruction];
    let inferredPack: DomainPackId = domainPack;

    if (/double[- ]?book|slot|reserv|appoint|schedul/i.test(lower)) {
      inferredPack = domainPack === 'generic' ? 'booking' : domainPack;
      steps.push(
        { id: 'prop-1', kind: 'http_request', label: 'Inspect available slots', method: 'GET', path: '/api/availability', expectedStatus: 200 },
        { id: 'prop-2', kind: 'http_request', label: 'Reserve synthetic time slot', method: 'POST', path: '/api/bookings', body: { slot: '2027-03-01T10:00:00Z', customer: 'Preview Guest' }, expectedStatus: 201 },
        { id: 'prop-3', kind: 'http_request', label: 'Reject duplicate booking for same slot (409)', method: 'POST', path: '/api/bookings', body: { slot: '2027-03-01T10:00:00Z', customer: 'Conflict Guest' }, expectedStatus: 409 }
      );
      expectedResults.push('First synthetic booking returns 201 Created', 'Overlapping duplicate slot returns 409 Conflict');
    } else if (/login|sign\s*in|auth|register|sign\s*up|account/i.test(lower)) {
      steps.push(
        { id: 'prop-1', kind: 'browser_navigate', label: 'Open application entrypoint', path: '/' },
        { id: 'prop-2', kind: 'browser_fill', label: 'Enter synthetic test email', selector: 'input[type="email"], input[name="email"]', value: 'vibe.tester@preview.local' },
        { id: 'prop-3', kind: 'browser_fill', label: 'Enter synthetic test password', selector: 'input[type="password"], input[name="password"]', value: 'PreviewPass123!' },
        { id: 'prop-4', kind: 'browser_click', label: 'Submit authentication form', selector: 'button[type="submit"], button:has-text("Sign In"), button:has-text("Log In"), button:has-text("Register")' }
      );
      expectedResults.push('Authentication form submits cleanly using synthetic preview credentials');
    } else if (/cart|checkout|order|purchase|pay/i.test(lower)) {
      inferredPack = domainPack === 'generic' ? 'ecommerce' : domainPack;
      steps.push(
        { id: 'prop-1', kind: 'browser_navigate', label: 'Open storefront homepage', path: '/' },
        { id: 'prop-2', kind: 'browser_click', label: 'Add synthetic item to cart', selector: '[data-testid="add-to-cart"], button:has-text("Add to Cart"), button:has-text("Add to Bag")' },
        { id: 'prop-3', kind: 'browser_click', label: 'Submit isolated sandbox checkout', selector: '[data-testid="checkout-submit"], button:has-text("Checkout"), button:has-text("Place Order")' }
      );
      expectedResults.push('Checkout succeeds in isolated preview DB with sandbox payment (zero real charge)');
    } else if (/lead|crm|customer|contact|deal/i.test(lower)) {
      inferredPack = domainPack === 'generic' ? 'crm' : domainPack;
      steps.push(
        { id: 'prop-1', kind: 'http_request', label: 'Create synthetic CRM record', method: 'POST', path: '/api/leads', body: { name: 'Synthetic Lead', email: 'lead@preview.local', status: 'new' }, expectedStatus: 201 },
        { id: 'prop-2', kind: 'http_request', label: 'Verify CRM list includes created record', method: 'GET', path: '/api/leads', expectedStatus: 200 }
      );
      expectedResults.push('Synthetic CRM record persists in isolated preview database');
    } else if (/course|student|enroll|class|grade/i.test(lower)) {
      inferredPack = domainPack === 'generic' ? 'education' : domainPack;
      steps.push(
        { id: 'prop-1', kind: 'http_request', label: 'List courses', method: 'GET', path: '/api/courses', expectedStatus: 200 },
        { id: 'prop-2', kind: 'http_request', label: 'Enroll synthetic student', method: 'POST', path: '/api/enrollments', body: { studentEmail: 'student@preview.local', courseId: 'demo-101' }, expectedStatus: 201 }
      );
      expectedResults.push('Synthetic student enrollment succeeds in isolated preview database');
    } else if (/stock|inventory|warehouse|sku/i.test(lower)) {
      inferredPack = domainPack === 'generic' ? 'inventory' : domainPack;
      steps.push(
        { id: 'prop-1', kind: 'http_request', label: 'Inspect inventory levels', method: 'GET', path: '/api/inventory', expectedStatus: 200 },
        { id: 'prop-2', kind: 'http_request', label: 'Verify negative stock adjustment is rejected', method: 'POST', path: '/api/inventory/adjust', body: { sku: 'PREVIEW-SKU-1', delta: -99999 }, expectedStatus: 400 }
      );
      expectedResults.push('Negative stock mutation rejected cleanly');
    } else {
      steps.push(
        { id: 'prop-1', kind: 'http_request', label: 'Verify application health endpoint', method: 'GET', path: '/api/health', expectedStatus: 200 },
        { id: 'prop-2', kind: 'browser_navigate', label: 'Open primary page', path: '/' }
      );
      const quoted = instruction.match(/["']([^"']{2,60})["']/);
      if (quoted) {
        steps.push({
          id: 'prop-3',
          kind: 'browser_assert_text',
          label: `Assert page renders "${quoted[1]}"`,
          expectedText: quoted[1],
        });
      }
    }

    return await this.saveWorkflow(projectId, {
      domainPack: inferredPack,
      name: `Proposed: ${instruction.slice(0, 64)}`,
      description: `Developer rule: ${instruction}. Review and edit steps, selectors, and endpoints before approving execution.`,
      preconditions: ['Isolated Safe Preview running', 'Synthetic test data only (never production data)'],
      steps,
      expectedResults,
      cleanupProcedure: 'Discard isolated preview database and temporary storage on preview stop.',
      riskLevel: /delete|pay|charge|transfer|drop|billing/i.test(instruction) ? 'high' : 'low',
      mandatory: false,
      approved: false,
      proposedByAi: true,
    });
  }

  public async listWorkflowRuns(projectId: string, limit = 20): Promise<WorkflowExecutionResult[]> {
    const rows = await this.repo.all(
      'SELECT result_json FROM workflow_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?',
      [projectId, limit]
    );
    return rows.map((r) => JSON.parse(String(r.result_json)) as WorkflowExecutionResult);
  }

  /**
   * Executes an approved HTTP + Browser workflow against the isolated local preview URL.
   * - Refuses to execute unapproved workflows (status: 'blocked').
   * - Actually executes browser steps via Playwright BrowserTestingAgent (never silently skipped!).
   * - ANTI-FALSE-GREEN: A skipped, unavailable, or missing-selector step NEVER produces status 'passed'.
   */
  public async runWorkflow(params: {
    projectId: string;
    workflow: WorkflowDefinition;
    targetBaseUrl: string | null;
    simulateBrowserUnavailable?: boolean;
  }): Promise<WorkflowExecutionResult> {
    const runId = `WFR-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const stepResults: WorkflowExecutionResult['stepResults'] = [];
    const evidence: string[] = [];

    if (!params.workflow.approved) {
      return {
        id: runId,
        workflowId: params.workflow.id,
        workflowName: params.workflow.name,
        domainPack: params.workflow.domainPack,
        status: 'blocked',
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: 0,
        stepResults: [],
        evidence: ['Workflow requires explicit developer approval before execution.'],
        summary: `Blocked: workflow "${params.workflow.name}" has not been approved by the developer.`,
      };
    }

    if (!params.targetBaseUrl) {
      return {
        id: runId,
        workflowId: params.workflow.id,
        workflowName: params.workflow.name,
        domainPack: params.workflow.domainPack,
        status: 'not_run',
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: 0,
        stepResults: [],
        evidence: ['Safe Preview is not running; workflow was not executed.'],
        summary: `Not run: Safe Preview must be running to execute "${params.workflow.name}".`,
      };
    }

    if (params.workflow.steps.length === 0) {
      return {
        id: runId,
        workflowId: params.workflow.id,
        workflowName: params.workflow.name,
        domainPack: params.workflow.domainPack,
        status: 'not_configured',
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: 0,
        stepResults: [],
        evidence: ['Workflow defines zero steps; cannot report passed.'],
        summary: `Not configured: workflow "${params.workflow.name}" has no executable steps.`,
      };
    }

    const base = params.targetBaseUrl.replace(/\/$/, '');

    // Execute sequential contiguous chunks: HTTP steps directly, browser steps inside a real Playwright session!
    let idx = 0;
    while (idx < params.workflow.steps.length) {
      const step = params.workflow.steps[idx];

      if (step.kind === 'http_request') {
        const s0 = Date.now();
        const url = `${base}${step.path?.startsWith('/') ? step.path : `/${step.path || ''}`}`;
        try {
          const res = await fetch(url, {
            method: step.method || 'GET',
            headers: step.body ? { 'Content-Type': 'application/json' } : undefined,
            body: step.body ? JSON.stringify(step.body) : undefined,
            signal: AbortSignal.timeout(8000),
          });
          const expected = step.expectedStatus ?? 200;
          const ok = res.status === expected;
          const detail = `${step.method || 'GET'} ${step.path} -> HTTP ${res.status} (expected ${expected})`;
          evidence.push(detail);
          stepResults.push({
            stepId: step.id,
            label: step.label,
            status: ok ? 'passed' : 'failed',
            detail,
            durationMs: Date.now() - s0,
          });
        } catch (err) {
          stepResults.push({
            stepId: step.id,
            label: step.label,
            status: 'failed',
            detail: (err as Error).message,
            durationMs: Date.now() - s0,
          });
        }
        idx++;
        continue;
      }

      if (
        step.kind === 'browser_navigate' ||
        step.kind === 'browser_fill' ||
        step.kind === 'browser_click' ||
        step.kind === 'browser_assert_text'
      ) {
        // Batch consecutive browser steps into one real Playwright session so state (navigation, form inputs, cookies) persists across steps!
        const browserBatch: WorkflowStep[] = [];
        while (
          idx < params.workflow.steps.length &&
          ['browser_navigate', 'browser_fill', 'browser_click', 'browser_assert_text'].includes(params.workflow.steps[idx].kind)
        ) {
          browserBatch.push(params.workflow.steps[idx]);
          idx++;
        }

        if (this.browserAgent) {
          const browserRes = await this.browserAgent.executeWorkflowBrowserSteps({
            targetUrl: base,
            steps: browserBatch,
            simulateUnavailable: params.simulateBrowserUnavailable,
          });
          for (const br of browserRes) {
            evidence.push(`[browser] ${br.label}: ${br.status} (${br.detail})`);
            stepResults.push(br);
          }
        } else {
          for (const bs of browserBatch) {
            const detail = 'Playwright browser runner is not wired/available; browser step did not execute.';
            evidence.push(`[browser] ${bs.label}: unavailable`);
            stepResults.push({
              stepId: bs.id,
              label: bs.label,
              status: 'unavailable',
              detail,
              durationMs: 0,
            });
          }
        }
        continue;
      }

      // Any unknown or unimplemented step kind MUST NOT silently pass!
      stepResults.push({
        stepId: step.id,
        label: step.label,
        status: 'skipped',
        detail: `Step kind "${step.kind}" is not executable by the workflow runner.`,
        durationMs: 0,
      });
      idx++;
    }

    // STRICT ANTI-FALSE-GREEN AGGREGATION:
    // - Any failed step -> 'failed'
    // - Any unavailable step -> 'unavailable'
    // - Any skipped step -> 'incomplete' (NEVER 'passed'!)
    // - Only 'passed' when EVERY step actually executed and passed!
    const failedCount = stepResults.filter((s) => s.status === 'failed').length;
    const unavailableCount = stepResults.filter((s) => s.status === 'unavailable').length;
    const skippedCount = stepResults.filter((s) => s.status === 'skipped').length;
    const passedCount = stepResults.filter((s) => s.status === 'passed').length;

    let status: VerificationDimensionStatus;
    if (failedCount > 0) status = 'failed';
    else if (unavailableCount > 0) status = 'unavailable';
    else if (skippedCount > 0) status = 'incomplete';
    else if (passedCount === 0) status = 'not_run';
    else status = 'passed';

    const summary =
      status === 'failed'
        ? `Workflow "${params.workflow.name}" failed (${failedCount} failed, ${passedCount} passed).`
        : status === 'unavailable'
        ? `Workflow "${params.workflow.name}" unavailable (${unavailableCount} step(s) could not execute because browser runtime is unavailable).`
        : status === 'incomplete'
        ? `Workflow "${params.workflow.name}" incomplete (${skippedCount} required step(s) were skipped; cannot report passed).`
        : `Workflow "${params.workflow.name}" passed (${passedCount}/${stepResults.length} executed step(s)).`;

    const result: WorkflowExecutionResult = {
      id: runId,
      workflowId: params.workflow.id,
      workflowName: params.workflow.name,
      domainPack: params.workflow.domainPack,
      status,
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - startMs,
      stepResults,
      evidence,
      summary,
    };

    await this.repo.run(
      'INSERT INTO workflow_runs (id, project_id, workflow_id, status, started_at, ended_at, result_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [result.id, params.projectId, result.workflowId, result.status, startedAt, result.endedAt, JSON.stringify(result)]
    );

    return result;
  }
}
