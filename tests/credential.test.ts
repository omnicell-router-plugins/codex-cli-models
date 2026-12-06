import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { join } from 'node:path';
import { childEnv, codexHomeFor, credentialFor } from '../credential.js';
import { BridgeInputError } from '../errors.js';

describe('codex credentials', () => {
  it('treats an empty value and the machine marker as the same door', () => {
    assert.equal(credentialFor(undefined).id, 'machine');
    assert.equal(credentialFor('ocr:machine').id, 'machine');
    assert.equal(codexHomeFor('D:/ocr', credentialFor('ocr:machine')), undefined);
  });

  it('hashes an API key stably and keeps the home path free of a colon', () => {
    const a = credentialFor('sk-test');
    const b = credentialFor('sk-test');
    assert.equal(a.id, b.id);
    assert.equal(a.door, 'key');
    assert.match(a.id, /^key:[0-9a-f]{16}$/);
    const home = codexHomeFor('D:/ocr', a);
    assert.equal(home, join('D:/ocr', 'plugins', 'codex-cli-homes', a.id.replaceAll(':', '-')));
    assert.equal(home?.split(/[\\/]/).at(-1)?.includes(':'), false);
  });

  it('accepts an issued home id and rejects a short or path-like one', () => {
    const id = '12345678-abcd-4abc-8abc-1234567890ab';
    const cred = credentialFor(`ocr:codex:${id}`);
    assert.equal(cred.door, 'home');
    assert.equal(codexHomeFor('D:/ocr', cred), join('D:/ocr', 'plugins', 'codex-cli-homes', id));
    assert.throws(() => credentialFor('ocr:codex:short'), BridgeInputError);
    assert.throws(() => credentialFor('ocr:codex:../secret'), BridgeInputError);
  });

  it('strips an ambient proxy and sets only the gateway verdict', () => {
    const env = childEnv('/tmp/home', 'http://127.0.0.1:9', {
      PATH: 'kept',
      HTTP_PROXY: 'http://leak',
      HTTPS_PROXY: 'http://leak',
      ALL_PROXY: 'http://leak',
      http_proxy: 'http://leak',
    });
    assert.equal(env.CODEX_HOME, '/tmp/home');
    assert.equal(env.PATH, 'kept');
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:9');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:9');
    assert.equal(env.ALL_PROXY, 'http://127.0.0.1:9');
    assert.equal(env.http_proxy, undefined);
  });
});
