import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { quotaFromRead, windowsFromRateLimits } from '../quota.js';

describe('codex quota', () => {
  it('turns used percent into remaining and scales reset seconds', () => {
    const windows = windowsFromRateLimits({
      rateLimits: { primary: { usedPercent: 25, resetsAt: 1_700_000_000 }, secondary: { usedPercent: 0, resetsAt: 1_700_000_100 } },
    });
    assert.equal(windows[0]?.name, 'codex primary');
    assert.equal(windows[0]?.used, 25);
    assert.equal(windows[0]?.total, 100);
    assert.equal(windows[0]?.remainingPct, 75);
    assert.equal(windows[0]?.resetAt, 1_700_000_000_000);
  });

  it('prefers per-limit buckets and keeps the plan', () => {
    const outcome = quotaFromRead({
      rateLimits: { primary: { usedPercent: 90 } },
      rateLimitsByLimitId: {
        codex: { limitId: 'codex', primary: { usedPercent: 10, resetsAt: 5 } },
      },
    }, 'plus');
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.plan, 'plus');
    assert.equal(outcome.windows.length, 1);
    assert.equal(outcome.windows[0]?.name, 'codex primary');
    assert.equal(outcome.windows[0]?.remainingPct, 90);
  });
});
