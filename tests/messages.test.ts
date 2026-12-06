import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ChatMessage } from '../../../backend/src/types/openai.js';
import { BridgeInputError } from '../errors.js';
import { decideTurn, effortOf, outputSchemaOf, seedPrompt, usageFromTokens } from '../messages.js';

const history: ChatMessage[] = [
  { role: 'system', content: 'be brief' },
  { role: 'user', content: 'hello' },
  { role: 'assistant', content: 'hi' },
  { role: 'user', content: 'next' },
];

describe('codex messages', () => {
  it('seeds the transcript the client already sent', () => {
    const seed = seedPrompt(history);
    assert.equal(typeof seed, 'string');
    assert.match(String(seed), /User:\nhello/);
    assert.match(String(seed), /Assistant:\nhi/);
    assert.match(String(seed), /User:\nnext/);
  });

  it('keeps a single user message verbatim', () => {
    assert.equal(seedPrompt([{ role: 'user', content: 'only' }]), 'only');
  });

  it('forwards only the latest user turn once a thread is open', () => {
    const action = decideTurn(history, []);
    assert.equal(action.type, 'user');
    if (action.type === 'user') assert.equal(action.text, 'next');
  });

  it('settles a parked call and treats a following user line as an interjection', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'run it' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'done' },
    ];
    const settled = decideTurn(messages, ['call_1']);
    assert.equal(settled.type, 'tools');
    const mixed: ChatMessage[] = [...messages, { role: 'user', content: 'also this' }];
    const both = decideTurn(mixed, ['call_1']);
    assert.equal(both.type, 'tools');
    if (both.type === 'tools') assert.equal(both.text, 'also this');
  });

  it('reports missing tool results', () => {
    const action = decideTurn([{ role: 'user', content: 'again' }], ['call_1']);
    assert.equal(action.type, 'error');
  });

  it('drops a none effort and rejects json_object', () => {
    assert.equal(effortOf({ effort: 'none' }), undefined);
    assert.equal(effortOf({ effort: 'high' }), 'high');
    assert.throws(() => outputSchemaOf({ responseFormat: { type: 'json_object' } }), BridgeInputError);
    assert.deepEqual(outputSchemaOf({ responseFormat: { type: 'json_schema', json_schema: { schema: { type: 'object' } } } }), { type: 'object' });
  });

  it('adds cached tokens into the prompt and skips an all-zero skeleton', () => {
    const usage = usageFromTokens({ input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 });
    assert.equal(usage?.prompt_tokens, 14);
    assert.equal(usage?.prompt_tokens_details?.cached_tokens, 4);
    assert.equal(usage?.total_tokens, 16);
    assert.equal(usageFromTokens({ inputTokens: 0, outputTokens: 0 }), undefined);
  });
});
