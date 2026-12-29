// The five ratings are defined in ONE place (definitions.ts) and every consumer states them
// from it: the lens prompts, the public methodology data and docs/event-vocabulary.md.

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { estimateTokens } from '../llm/index.ts';
import {
  FRAMING_LENS_SYSTEM_PROMPT,
  REFUTE_LENS_SYSTEM_PROMPT,
  SOURCING_LENS_SYSTEM_PROMPT,
  CACHE_MINIMUM_SONNET_TOKENS,
} from './panel.ts';
import { RATING_DEFINITIONS, RATING_PRINCIPLES } from './definitions.ts';

const here = dirname(fileURLToPath(import.meta.url));
const LENS_PROMPTS = {
  refute: REFUTE_LENS_SYSTEM_PROMPT,
  sourcing: SOURCING_LENS_SYSTEM_PROMPT,
  framing: FRAMING_LENS_SYSTEM_PROMPT,
};

describe('rating definitions', () => {
  test('the owner-directed wording is exactly what the definitions say', () => {
    const byVerdict = Object.fromEntries(RATING_DEFINITIONS.map((d) => [d.verdict, d.definition]));
    assert.equal(byVerdict['TRUE'], 'the primary elements of the claim are accurate and nothing significant is missing.');
    assert.equal(byVerdict['SUBSTANTIALLY TRUE'], 'the core is accurate; a secondary detail is off, rounded, or needs clarification.');
    assert.equal(byVerdict['MISLEADING'], 'accurate in part, but omitted or distorted context changes the overall impression.');
    assert.equal(byVerdict['FALSE'], 'the primary elements are demonstrably inaccurate.');
    assert.equal(byVerdict['UNVERIFIABLE'], 'the evidence does not settle it.');
    assert.equal(RATING_DEFINITIONS.find((d) => d.verdict === 'UNVERIFIABLE')?.never_aired, true);
  });

  for (const [lens, prompt] of Object.entries(LENS_PROMPTS)) {
    test(`the ${lens} lens states every definition as written`, () => {
      for (const d of RATING_DEFINITIONS) {
        assert.ok(prompt.includes(`${d.verdict}${d.never_aired ? ' (never aired)' : ''} — ${d.definition}`), `${lens}: ${d.verdict}`);
      }
    });

    test(`the ${lens} lens carries every principle, each with its worked example`, () => {
      assert.equal(RATING_PRINCIPLES.length, 7);
      for (const p of RATING_PRINCIPLES) {
        assert.ok(prompt.includes(p.name), `${lens}: ${p.name}`);
        assert.ok(prompt.includes(p.example), `${lens}: example for ${p.name}`);
      }
    });

    test(`the ${lens} lens no longer says a wrong figure is FALSE whatever the direction`, () => {
      assert.ok(!/is FALSE, not a rounding error/.test(prompt));
    });

    test(`the ${lens} lens prompt clears the Sonnet 5 cache minimum with margin`, () => {
      assert.ok(estimateTokens(prompt) >= CACHE_MINIMUM_SONNET_TOKENS * 1.25, `~${estimateTokens(prompt)} estimated tokens`);
    });
  }

  test('the principles name the cases the fifth run got wrong: understatement, and out of context', () => {
    const text = RATING_PRINCIPLES.map((p) => `${p.name} ${p.instruction} ${p.example}`).join('\n');
    assert.match(text, /understate/i);
    assert.match(text, /more than 500/);
    assert.match(text, /MISLEADING, not FALSE/);
  });

  test('the public methodology data carries the same definitions and principles', async () => {
    const { ratingDefinitionsInfo } = await import('../log/methodology.ts');
    const info = ratingDefinitionsInfo();
    assert.deepEqual(
      info.definitions.map((d) => [d.verdict, d.definition]),
      RATING_DEFINITIONS.map((d) => [d.verdict, d.definition]),
    );
    assert.equal(info.definitions.find((d) => d.verdict === 'UNVERIFIABLE')?.never_aired, true);
    assert.deepEqual(info.principles.map((p) => p.name), RATING_PRINCIPLES.map((p) => p.name));
  });

  test('docs/event-vocabulary.md states the same definitions', () => {
    const doc = readFileSync(join(here, '..', '..', '..', 'docs', 'event-vocabulary.md'), 'utf8');
    for (const d of RATING_DEFINITIONS) {
      assert.ok(doc.includes(`${d.verdict}${d.never_aired ? ' (never aired)' : ''}** — ${d.definition}`), `docs: ${d.verdict}`);
    }
    for (const p of RATING_PRINCIPLES) assert.ok(doc.includes(p.name), `docs: ${p.name}`);
  });
});
