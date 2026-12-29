// ── model-prefill tests ───────────────────────────────────────────────────────
//
// All offline via FakeLlmClient — no API key, no network. Covers PRD rule 29's
// three failure modes (error, malformed output, LOW confidence) plus the
// success path, and confirms the exact model/schema contract from §7.1.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FakeLlmClient, HAIKU_4_5 } from '../../llm/index.ts';
import { modelPrefill } from './model-prefill.ts';
import type { PrefillInput } from '../types.ts';

const INPUT: PrefillInput = { title: 'Fox News GOP Debate Panel Discussion' };

describe('modelPrefill', () => {
  test('calls claude-haiku-4-5-20251001 with output_config-style structured schema', async () => {
    const fake = new FakeLlmClient([
      { type: 'success', data: { participants: [], confidence: 'HIGH' } },
    ]);
    await modelPrefill(fake, INPUT);
    assert.equal(fake.callCount, 1);
    const call = fake.calls[0]!;
    assert.equal(call.model, HAIKU_4_5);
    assert.ok(call.outputSchema.schema, 'expected an outputSchema.schema to be present');
    const schema = call.outputSchema.schema as {
      required: string[];
      properties: { participants: unknown; confidence: { enum: string[] } };
    };
    assert.deepEqual(schema.required, ['participants', 'confidence']);
    assert.deepEqual(schema.properties.confidence.enum, ['HIGH', 'MEDIUM', 'LOW']);
  });

  test('HIGH confidence returns the participants verbatim', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: {
          participants: [
            { name: 'Harris', full_name: 'Kamala Harris', role: 'participant' },
            { name: 'Moderator', role: 'moderator' },
          ],
          event_date: '2024-09-10',
          confidence: 'HIGH',
        },
      },
    ]);
    const outcome = await modelPrefill(fake, INPUT);
    assert.notEqual(outcome, null);
    assert.equal(outcome!.participants.length, 2);
    assert.equal(outcome!.participants[0]!.name, 'Harris');
    assert.equal(outcome!.participants[0]!.full_name, 'Kamala Harris');
    assert.equal(outcome!.participants[1]!.role, 'moderator');
    assert.equal(outcome!.event_date, '2024-09-10');
  });

  test('MEDIUM confidence is trusted (only LOW is rejected)', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: { participants: [{ name: 'Harris', role: 'participant' }], confidence: 'MEDIUM' },
      },
    ]);
    const outcome = await modelPrefill(fake, INPUT);
    assert.notEqual(outcome, null);
    assert.equal(outcome!.participants.length, 1);
  });

  test('rule 29: a client error returns null (empty roster)', async () => {
    const fake = new FakeLlmClient([{ type: 'error', error: new Error('rate limited') }]);
    const outcome = await modelPrefill(fake, INPUT);
    assert.equal(outcome, null);
  });

  test('rule 29: malformed output (missing required field) returns null', async () => {
    const fake = new FakeLlmClient([
      { type: 'success', data: { participants: [{ role: 'participant' }], confidence: 'HIGH' } },
    ]);
    const outcome = await modelPrefill(fake, INPUT);
    assert.equal(outcome, null);
  });

  test('rule 29: malformed output (participants not an array) returns null', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { participants: 'oops', confidence: 'HIGH' } }]);
    const outcome = await modelPrefill(fake, INPUT);
    assert.equal(outcome, null);
  });

  test('rule 29: an invalid role value returns null', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: { participants: [{ name: 'Harris', role: 'host' }], confidence: 'HIGH' },
      },
    ]);
    const outcome = await modelPrefill(fake, INPUT);
    assert.equal(outcome, null);
  });

  test('rule 29: confidence LOW returns null even with well-formed participants', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: { participants: [{ name: 'Harris', role: 'participant' }], confidence: 'LOW' },
      },
    ]);
    const outcome = await modelPrefill(fake, INPUT);
    assert.equal(outcome, null);
  });
});
