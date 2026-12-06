import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dedupeModels, modelToDef } from '../catalog.js';

describe('codex catalog', () => {
  it('keeps an effort table that cannot be turned off', () => {
    const def = modelToDef({
      model: 'gpt-5.2-codex',
      displayName: 'Codex',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      inputModalities: ['text', 'image'],
    });
    assert.equal(def.reasoningDisableable, false);
    const options = def.reasoningOptions as Array<{ type: string; values: string[] }>;
    assert.deepEqual(options, [{ type: 'effort', values: ['low', 'high'] }]);
    assert.equal(options[0]?.values.includes('none'), false);
    assert.equal(def.attachment, true);
    assert.deepEqual(def.modalities, { input: ['text', 'image'] });
    assert.equal('cost' in def, false);
    assert.equal('tool_call' in def, false);
  });

  it('does not invent a context window', () => {
    const def = modelToDef({ id: 'gpt-5.2' });
    assert.equal('limit' in def, false);
    assert.equal(def.attachment, true);
  });

  it('drops hidden rows and lets the default row win', () => {
    const rows = dedupeModels([
      { model: 'gpt-5.2', hidden: true, displayName: 'hidden' },
      { model: 'gpt-5.2', displayName: 'first' },
      { model: 'gpt-5.2', displayName: 'default', isDefault: true },
      { model: 'gpt-5.2', displayName: 'later' },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.displayName, 'default');
  });
});
