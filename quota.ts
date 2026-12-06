import type { QuotaProbeOutcome, QuotaWindow } from '../../backend/src/quota/types.js';

interface LimitWindow {
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: number;
}

interface LimitBucket {
  limitId?: string;
  limitName?: string | null;
  primary?: LimitWindow | null;
  secondary?: LimitWindow | null;
}

/**
 * `account/rateLimits/read` → quota windows.
 * `usedPercent` is usage, so remaining is the complement. The cap is the
 * percent scale itself: the server does not send an absolute token total.
 */
export function windowsFromRateLimits(body: unknown): QuotaWindow[] {
  if (!body || typeof body !== 'object') return [];
  const row = body as { rateLimits?: LimitBucket | null; rateLimitsByLimitId?: Record<string, LimitBucket> | null };
  const buckets: LimitBucket[] = [];
  if (row.rateLimitsByLimitId && typeof row.rateLimitsByLimitId === 'object') {
    for (const bucket of Object.values(row.rateLimitsByLimitId)) if (bucket) buckets.push(bucket);
  } else if (row.rateLimits) {
    buckets.push(row.rateLimits);
  }
  const windows: QuotaWindow[] = [];
  for (const bucket of buckets) {
    const label = (bucket.limitName || bucket.limitId || 'codex').trim() || 'codex';
    pushWindow(windows, `${label} primary`, bucket.primary);
    pushWindow(windows, `${label} secondary`, bucket.secondary);
  }
  return windows;
}

function pushWindow(windows: QuotaWindow[], name: string, window: LimitWindow | null | undefined): void {
  const used = window?.usedPercent;
  if (typeof used !== 'number' || !Number.isFinite(used)) return;
  const resets = window?.resetsAt;
  windows.push({
    name,
    used,
    total: 100,
    remainingPct: Math.max(0, Math.min(100, 100 - used)),
    resetAt: typeof resets === 'number' && Number.isFinite(resets) ? resets * 1000 : null,
    unlimited: false,
  });
}

export function quotaFromRead(body: unknown, plan?: string): QuotaProbeOutcome {
  const windows = windowsFromRateLimits(body);
  return { ok: true, windows, ...(plan ? { plan } : {}) };
}
