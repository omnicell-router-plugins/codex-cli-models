import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { CodexLink, RpcMessage } from '../link.js';
import { pollWebLogin, resetWebLogins, startWebLogin } from '../login.js';

const home = mkdtempSync(join(tmpdir(), 'codex-login-'));
after(() => {
  resetWebLogins();
  rmSync(home, { recursive: true, force: true });
});

function fakeLink(): { link: CodexLink; emit: (msg: RpcMessage) => void; closed: () => boolean } {
  let onEvent: ((msg: RpcMessage) => void) | undefined;
  let closed = false;
  const link: CodexLink = {
    request: async (method) => {
      if (method === 'account/login/start') return { authUrl: 'https://auth.example/codex' };
      throw new Error(method);
    },
    notify() {},
    respond() {},
    respondError() {},
    subscribe() { return () => undefined; },
    onGlobal(fn) {
      onEvent = fn;
      return () => { if (onEvent === fn) onEvent = undefined; };
    },
    onClose() { return () => undefined; },
    close() { closed = true; },
  };
  return { link, emit: (msg) => onEvent?.(msg), closed: () => closed };
}

describe('codex web login', () => {
  it('waits for the completed notification and keeps the process for adopt', async () => {
    const fake = fakeLink();
    try {
      const started = await startWebLogin({
        ocrHome: () => home,
        spawn: async () => fake.link,
      }, 'codex-cli-a');
      assert.equal(started.authUrl, 'https://auth.example/codex');
      assert.deepEqual(await pollWebLogin('codex-cli-a'), { done: false });
      fake.emit({ method: 'account/login/completed', params: { success: true } });
      const done = await pollWebLogin('codex-cli-a');
      assert.equal(done.done, true);
      assert.match(done.token ?? '', /^ocr:codex:[a-zA-Z0-9-]{8,80}$/);
      assert.equal(done.link, fake.link);
      assert.equal(fake.closed(), false);
    } finally {
      resetWebLogins();
    }
  });

  it('returns the vendor error and drops the home', async () => {
    const fake = fakeLink();
    try {
      await startWebLogin({ ocrHome: () => home, spawn: async () => fake.link }, 'codex-cli-b');
      fake.emit({ method: 'account/login/completed', params: { success: false, error: 'denied' } });
      const done = await pollWebLogin('codex-cli-b');
      assert.equal(done.done, true);
      assert.equal(done.error, 'denied');
      assert.equal(done.token, undefined);
      assert.equal(fake.closed(), true);
    } finally {
      resetWebLogins();
    }
  });
});
