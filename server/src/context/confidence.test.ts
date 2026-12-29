// ── Confidence scoring tests ──────────────────────────────────────────────────
//
// prds/context-track.md §4.8, §5, acceptance 2 and 9.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SourceRef } from '../core/envelope.ts';
import {
  CENTER_ADJACENT_BANDS,
  CONTEXT_CONFIDENCE_LABEL_THRESHOLDS,
  UNDATED_TOPIC_CONFIDENCE_MULTIPLIER,
  UNRATED_CREDIBILITY,
  isCenterAdjacentBand,
  runConfidenceTuningHarness,
  scoreConfidence,
  type ConfidenceFixtureEntry,
} from './confidence.ts';
import { CONFIDENCE_WEIGHTS, type CandidateFact, type ConfidenceInput } from './types.ts';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = resolve(THIS_DIR, '../../fixtures/context/source-quality.json');

interface RawFixtureEntry {
  id: string;
  category: string;
  kind: 'topic_context' | 'record_context';
  relevance: number;
  specific: boolean;
  expected_credibility_band: string;
  expected_specific: boolean;
  expected_record_eligible: boolean;
  candidate: CandidateFact;
}

function loadFixture(): RawFixtureEntry[] {
  const raw = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as { candidates: RawFixtureEntry[] };
  return raw.candidates;
}

// exactOptionalPropertyTypes is on (tsconfig.json) — SourceRef.published and
// .bias_rating cannot be explicitly assigned `undefined`. Overrides pass
// `null` to mean "omit this optional field," rather than `undefined`, which
// TypeScript would reject as an assignment to a non-optional-shaped type.
type SourceOverrides = { url?: string; title?: string; publisher?: string; published?: string | null; bias_rating?: string | null };

function centerSource(overrides: SourceOverrides = {}): SourceRef {
  const merged: Record<string, unknown> = {
    url: 'https://bls.gov/news.release/empsit.nr0.htm',
    title: 'Employment Situation Summary',
    publisher: 'U.S. Bureau of Labor Statistics',
    published: '2026-05-01',
    bias_rating: 'center',
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged as unknown as SourceRef;
}

// ── Rule 28 / acceptance 2: no source scores zero and is DISCARDED ───────────

describe('scoreConfidence — no source', () => {
  test('discards rather than suppresses a bubble with no resolvable source', () => {
    const input: ConfidenceInput = { source: null, relevance: 0.9, specific: true };
    const score = scoreConfidence(input, 'topic_context');
    assert.equal(score.confidence, 0);
    assert.equal(score.confidence_label, 'LOW');
    // The distinguishing bit: discarded, not merely a low score that some
    // downstream suppress threshold happens to catch.
    assert.equal(score.discarded, true);
  });

  test('discards for record_context too, with no source', () => {
    const input: ConfidenceInput = { source: null, relevance: 1, specific: true };
    const score = scoreConfidence(input, 'record_context');
    assert.equal(score.discarded, true);
    assert.equal(score.confidence, 0);
  });
});

// ── §5: undated source — hard reject for record, soft penalty for topic ──────

describe('scoreConfidence — undated source', () => {
  test('rejects (discards) an undated source for record_context', () => {
    const input: ConfidenceInput = {
      source: centerSource({ published: null }),
      relevance: 0.9,
      specific: false,
    };
    const score = scoreConfidence(input, 'record_context');
    assert.equal(score.discarded, true);
    assert.equal(score.confidence, 0);
  });

  test('allows an undated source for topic_context, at reduced confidence', () => {
    const withDate: ConfidenceInput = { source: centerSource(), relevance: 0.8, specific: true };
    const withoutDate: ConfidenceInput = {
      source: centerSource({ published: null }),
      relevance: 0.8,
      specific: true,
    };

    const datedScore = scoreConfidence(withDate, 'topic_context');
    const undatedScore = scoreConfidence(withoutDate, 'topic_context');

    assert.equal(datedScore.discarded, false);
    assert.equal(undatedScore.discarded, false);
    assert.ok(
      undatedScore.confidence < datedScore.confidence,
      `expected undated (${undatedScore.confidence}) < dated (${datedScore.confidence})`,
    );
    assert.equal(
      undatedScore.confidence,
      Math.min(1, datedScore.confidence * UNDATED_TOPIC_CONFIDENCE_MULTIPLIER),
    );
  });

  test('treats an empty-string published date the same as missing', () => {
    const input: ConfidenceInput = { source: centerSource({ published: '' }), relevance: 0.7, specific: true };
    const score = scoreConfidence(input, 'record_context');
    assert.equal(score.discarded, true);
  });
});

// ── Rule 27: weighting arithmetic ─────────────────────────────────────────────

describe('scoreConfidence — weighting arithmetic', () => {
  test('a fully-credible, fully-relevant, specific source scores 1.0', () => {
    const input: ConfidenceInput = { source: centerSource(), relevance: 1, specific: true };
    const score = scoreConfidence(input, 'topic_context');
    assert.equal(
      score.confidence,
      CONFIDENCE_WEIGHTS.source_credibility * 1 +
        CONFIDENCE_WEIGHTS.model_relevance * 1 +
        CONFIDENCE_WEIGHTS.source_specificity * 1,
    );
    assert.equal(score.confidence, 1);
    assert.equal(score.confidence_label, 'HIGH');
  });

  test('an unrated, non-specific source with moderate relevance combines all three weighted terms', () => {
    const input: ConfidenceInput = {
      source: centerSource({ bias_rating: null }),
      relevance: 0.6,
      specific: false,
    };
    const score = scoreConfidence(input, 'topic_context');
    const expected =
      CONFIDENCE_WEIGHTS.source_credibility * UNRATED_CREDIBILITY +
      CONFIDENCE_WEIGHTS.model_relevance * 0.6 +
      CONFIDENCE_WEIGHTS.source_specificity * 0;
    assert.ok(Math.abs(score.confidence - expected) < 1e-9, `${score.confidence} !== ${expected}`);
  });

  test('a conspiracy-band source contributes zero credibility', () => {
    const input: ConfidenceInput = { source: centerSource({ bias_rating: 'conspiracy' }), relevance: 1, specific: true };
    const score = scoreConfidence(input, 'topic_context');
    const expected = CONFIDENCE_WEIGHTS.model_relevance * 1 + CONFIDENCE_WEIGHTS.source_specificity * 1;
    assert.ok(Math.abs(score.confidence - expected) < 1e-9);
  });

  test('clamps relevance above 1 rather than overflowing confidence past 1', () => {
    const input: ConfidenceInput = { source: centerSource(), relevance: 5, specific: true };
    const score = scoreConfidence(input, 'topic_context');
    assert.equal(score.confidence, 1);
  });

  test('confidence label thresholds match the context track routing thresholds (§3.3)', () => {
    assert.equal(CONTEXT_CONFIDENCE_LABEL_THRESHOLDS.high, 0.6);
    assert.equal(CONTEXT_CONFIDENCE_LABEL_THRESHOLDS.medium, 0.35);
  });
});

// ── Credibility bands ──────────────────────────────────────────────────────────

describe('isCenterAdjacentBand', () => {
  test('center, left-center, right-center are centre-adjacent', () => {
    for (const band of CENTER_ADJACENT_BANDS) {
      assert.equal(isCenterAdjacentBand(band), true);
    }
  });

  test('left, right, conspiracy, satire are not centre-adjacent', () => {
    for (const band of ['left', 'right', 'conspiracy', 'satire'] as const) {
      assert.equal(isCenterAdjacentBand(band), false);
    }
  });

  test('an unrated source (undefined) is not centre-adjacent', () => {
    assert.equal(isCenterAdjacentBand(undefined), false);
  });
});

// ── Rule 29 / acceptance 9: tuning harness reports a distribution ────────────

describe('runConfidenceTuningHarness', () => {
  const rawFixture = loadFixture();
  const fixture: ConfidenceFixtureEntry[] = rawFixture.map((e) => ({
    id: e.id,
    category: e.category,
    kind: e.kind,
    candidate: e.candidate,
    relevance: e.relevance,
    specific: e.specific,
  }));

  test('scores every fixture entry and reports total/discarded counts that sum correctly', () => {
    const report = runConfidenceTuningHarness(fixture);
    assert.equal(report.total, fixture.length);
    assert.equal(report.results.length, fixture.length);
    const nonDiscarded = report.results.filter((r) => !r.discarded).length;
    assert.equal(nonDiscarded + report.discarded, report.total);
    assert.equal(report.overall.count, nonDiscarded);
  });

  test('reports a per-category distribution with primary documents scoring at least as well as vague attribution', () => {
    const report = runConfidenceTuningHarness(fixture);
    const primary = report.byCategory['primary_document'];
    const vague = report.byCategory['vague_attribution'];
    assert.ok(primary, 'expected a primary_document bucket');
    assert.ok(vague, 'expected a vague_attribution bucket');
    assert.ok(
      primary.mean > vague.mean,
      `expected primary_document mean (${primary?.mean}) > vague_attribution mean (${vague?.mean})`,
    );
  });

  test('reports counts per confidence label that sum to the non-discarded total', () => {
    const report = runConfidenceTuningHarness(fixture);
    const labelSum = report.byLabel.HIGH + report.byLabel.MEDIUM + report.byLabel.LOW;
    assert.equal(labelSum, report.overall.count);
  });

  test('discards every fixture entry whose source has no publication date and is scored as record_context', () => {
    const report = runConfidenceTuningHarness(fixture);
    for (const entry of fixture) {
      if (entry.kind !== 'record_context') continue;
      const undated = !entry.candidate.source.published || entry.candidate.source.published.trim().length === 0;
      if (!undated) continue;
      const row = report.results.find((r) => r.id === entry.id);
      assert.ok(row, `expected a result row for ${entry.id}`);
      assert.equal(row!.discarded, true, `expected ${entry.id} to be discarded (undated, record_context)`);
    }
  });

  test('an empty fixture reports zero counts rather than throwing', () => {
    const report = runConfidenceTuningHarness([]);
    assert.equal(report.total, 0);
    assert.equal(report.discarded, 0);
    assert.deepEqual(report.overall, { count: 0, mean: 0, min: 0, max: 0 });
  });
});
