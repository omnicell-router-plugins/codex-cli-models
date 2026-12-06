import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { ChatMessage } from '../../../backend/src/types/openai.js';
import { SessionHub } from '../hub.js';
import { SessionMap } from '../session-map.js';
import type { BridgeContent, BridgeStep, CodexSession, OpenSpec, ToolResultInput } from '../session.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-hub-'));
after(() => rmSync(dir, { recursive: true, force: true }));

class FakeSession implements CodexSession {
  readonly pushes: BridgeContent[] = [];
  settles = 0;
  private pending: string[] = [];

  pendingIds(): string[] {
    return this.pending;
  }
  setDeltaListener(): void {}
  setProgressListener(): void {}
  pushUser(content: BridgeContent): Promise<BridgeStep> {
    this.pushes.push(content);
    this.pending = ['call_1'];
    return Promise.resolve({ kind: 'tools', text: null, calls: [{ id: 'call_1', name: 'echo', arguments: '{}' }] });
  }
  settleTools(_results: ToolResultInput[]): Promise<BridgeStep> {
    this.settles += 1;
    this.pending = [];
    return Promise.resolve({ kind: 'text', text: 'settled' });
  }
  interrupt(): void {}
  close(): Promise<void> {
    return Promise.resolve();
  }
}

describe('codex session hub', () => {
  it('seeds once, settles tools in place, and resumes only a user turn for the same account', async () => {
    const map = new SessionMap(join(dir, 'sessions.json'));
    const opened: OpenSpec[] = [];
    let account = 'acct-a';
    let session = new FakeSession();
    const hub = new SessionHub({
      async open(spec) {
        opened.push({ ...spec, onThreadId: undefined });
        session = new FakeSession();
        spec.onThreadId?.(account === 'acct-a' ? 'thr_a' : 'thr_b');
        return { session, first: session.pushUser(spec.firstUser) };
      },
    }, () => ({
      cwd: process.cwd(),
      ocrHome: dir,
      timeoutMs: 0,
      idleMs: 0,
      stepIdleMs: 0,
      sessionMap: map,
      account: async () => account,
    }));

    const first: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'next' },
    ];
    const seeded = await hub.handle('sess-1', first, undefined, 'gpt-5.2');
    assert.equal(seeded.kind, 'tools');
    assert.equal(opened.length, 1);
    assert.match(String(session.pushes[0]), /User:\nhello/);
    assert.equal(opened[0]?.resume, undefined);

    const follow: ChatMessage[] = [
      ...first,
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
    ];
    const settled = await hub.handle('sess-1', follow, undefined, 'gpt-5.2');
    assert.equal(settled.kind, 'text');
    assert.equal(session.settles, 1);
    assert.equal(opened.length, 1);

    await hub.releaseAll();
    const resumed = await hub.handle('sess-1', [
      ...follow,
      { role: 'assistant', content: 'settled' },
      { role: 'user', content: 'more' },
    ], undefined, 'gpt-5.2');
    assert.equal(resumed.kind, 'tools');
    assert.equal(opened[1]?.resume, 'thr_a');
    assert.equal(session.pushes[0], 'more');

    await hub.releaseAll();
    const orphan: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'echo', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_9', content: 'later' },
    ];
    await hub.handle('sess-1', orphan, undefined, 'gpt-5.2');
    assert.equal(opened.at(-1)?.resume, undefined);
    assert.match(String(session.pushes[0]), /Tool result:/);

    await hub.releaseAll();
    account = 'acct-b';
    await hub.handle('sess-1', [{ role: 'user', content: 'other account' }], undefined, 'gpt-5.2');
    assert.equal(opened.at(-1)?.resume, undefined);
    assert.equal(session.pushes[0], 'other account');
    await map.flushed();
  });
});
