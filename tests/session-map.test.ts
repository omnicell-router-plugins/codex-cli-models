import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { SessionMap } from '../session-map.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-sessions-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('codex session map', () => {
  it('binds a thr_ id, splits accounts, and drops a bad id', async () => {
    const map = new SessionMap(join(dir, 'sessions.json'));
    map.bind('sess', 'not a thread', 'fp');
    assert.equal(map.resumeId('sess'), undefined);
    map.bind('sess', 'thr_a', 'fp', 'acct-a');
    map.bind('sess', 'thr_b', 'fp', 'acct-b');
    assert.equal(map.resumeId('sess', 'acct-a'), 'thr_a');
    assert.equal(map.resumeId('sess', 'acct-b'), 'thr_b');
    assert.equal(map.resumeId('sess', 'acct-c'), undefined);
    map.forget('sess', 'acct-a');
    assert.equal(map.resumeId('sess', 'acct-a'), undefined);
    assert.equal(map.resumeId('sess', 'acct-b'), 'thr_b');
    await map.flushed();
  });
});
