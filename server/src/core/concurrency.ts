/**
 * Central project-level concurrency control & cross-client action throttling.
 * Shared across the HTTP API and all MCP clients to prevent racing builds/deployments
 * and enforce central action rate limits.
 */
export class ConcurrencyController {
  private readonly projectLocks = new Map<string, { operation: string; acquiredAt: string }>();
  private readonly actionBuckets = new Map<string, number[]>();

  public async withProjectLock<T>(projectId: string, operation: 'pipeline' | 'deployment' | 'rollback', fn: () => Promise<T>): Promise<T> {
    const key = `${projectId}:${operation === 'pipeline' ? 'pipeline' : 'deploy'}`;
    const existing = this.projectLocks.get(key);
    if (existing) {
      throw new Error(
        `Concurrency conflict: a '${existing.operation}' operation is already in progress for this project (started ${existing.acquiredAt}). Wait for it to finish.`
      );
    }
    this.projectLocks.set(key, { operation, acquiredAt: new Date().toISOString() });
    try {
      return await fn();
    } finally {
      this.projectLocks.delete(key);
    }
  }

  /**
   * Central sliding-window rate limiter across all callers (HTTP + multiple MCP clients).
   */
  public checkThrottle(bucketKey: string, maxPerWindow: number, windowMs = 60_000): void {
    const now = Date.now();
    const list = this.actionBuckets.get(bucketKey) ?? [];
    while (list.length > 0 && now - list[0] > windowMs) list.shift();
    if (list.length >= maxPerWindow) {
      throw new Error(`Throttled: '${bucketKey}' exceeded ${maxPerWindow} calls per ${Math.round(windowMs / 1000)}s.`);
    }
    list.push(now);
    this.actionBuckets.set(bucketKey, list);
  }
}
