import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Envelope, VerdictPayload } from '../core/envelope.ts';
import {
  DedupIndexStore,
  legacyIsDuplicate,
  newIsDuplicate,
  normalizeClaimKey,
  type LegacyCandidate,
} from './dedup.ts';
import { evaluateAlgorithm, legacyMatch, loadFixture as loadEvalFixture, newMatch } from './dedup-eval.ts';
import type { DuplicateReason } from './types.ts';

// ── Fixtures ──────────────────────────────────────────────────────────────────

interface ClaimPairFixture {
  a: string;
  b: string;
  duplicate: boolean;
  reason?: DuplicateReason;
  note?: string;
}

function loadFixture(): ClaimPairFixture[] {
  const path = new URL('../../fixtures/record/claim-pairs.json', import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8')) as ClaimPairFixture[];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

let seq = 0;
function makeVerdictEvent(
  sessionId: string,
  claim: string,
  mediaTs: number,
  overrides: Partial<Envelope<'verdict'>> = {},
): Envelope<'verdict'> {
  seq += 1;
  const payload: VerdictPayload = {
    claim,
    verdict: 'FALSE',
    explanation: 'test explanation',
    speaker_roster_id: null,
    source_utterance_ids: [],
    sources: [],
    panel: { outcome: 'unanimous', lens_verdicts: {} },
    confidence: 0.9,
    confidence_label: 'HIGH',
  };
  return {
    v: 1,
    id: `evt_${seq}`,
    session_id: sessionId,
    type: 'verdict',
    seq,
    emitted_at: new Date(1_800_000_000_000 + seq).toISOString(),
    media_ts: mediaTs,
    payload,
    ...overrides,
  };
}

function candidate(claim: string, eventId = 'evt_b', mediaTs = 100): LegacyCandidate {
  return { claim, eventId, mediaTs };
}

// ── normalizeClaimKey (still used by legacyIsDuplicate) ───────────────────────

test('normalizeClaimKey: lowercase, strip non-alphanumeric, keep words >=4 chars, sort, join', () => {
  const cases: Array<[string, string]> = [
    ['Hello World', 'hello world'],
    ['The cat sat', ''], // every word is under 4 chars
    ["Trump's economy", 'economy trumps'], // apostrophe stripped, not a word break
    ['$50 billion plan', 'billion plan'], // '50' is under 4 chars and dropped
    ['', ''],
    ['   ', ''],
    ['ABCD abcd', 'abcd abcd'], // case-folded but NOT deduped by normalizeClaimKey itself
    ['Zebra apple mango', 'apple mango zebra'], // alphabetically sorted
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeClaimKey(input), expected, `input: ${JSON.stringify(input)}`);
  }
});

// ── Legacy algorithm (kept for the before/after comparison) ──────────────────
//
// legacyIsDuplicate() is the ORIGINAL ported isDuplicate(), unchanged. These
// tests exist to prove it still behaves exactly as service-worker-ex.js did —
// including its known defects (asymmetry, dropped short numerals) — so that
// dedup-eval.ts's before/after comparison is measuring the real thing, not a
// strawman.

test('legacyIsDuplicate: exact normalized key match', () => {
  const result = legacyIsDuplicate(
    [candidate('Unemployment fell to three point five percent last month', 'evt_1', 100)],
    'unemployment fell to three point five percent last month!!',
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.reason, 'exact_key');
  assert.equal(result.matched_event_id, 'evt_1');
  assert.equal(result.overlap_ratio, 1);
});

test('legacyIsDuplicate: word overlap boundary at exactly 0.35 matches, just under does not', () => {
  const shared = Array.from({ length: 20 }, (_, i) => `shrd${String(i + 1).padStart(3, '0')}`);
  const incoming = shared.join(' ');
  const atThreshold = [
    ...shared.slice(0, 7),
    ...Array.from({ length: 13 }, (_, i) => `uniqa${String(i + 1).padStart(3, '0')}`),
  ].join(' '); // 7/20 = 0.35
  const belowThreshold = [
    ...shared.slice(0, 6),
    ...Array.from({ length: 14 }, (_, i) => `uniqb${String(i + 1).padStart(3, '0')}`),
  ].join(' '); // 6/20 = 0.30

  const atResult = legacyIsDuplicate([candidate(atThreshold, 'evt_at')], incoming);
  assert.equal(atResult.duplicate, true, 'ratio of exactly 0.35 must match (>= is inclusive)');
  assert.equal(atResult.reason, 'word_overlap');
  assert.equal(atResult.overlap_ratio, 0.35);

  const belowResult = legacyIsDuplicate([candidate(belowThreshold, 'evt_below')], incoming);
  assert.equal(belowResult.duplicate, false, 'ratio of 0.30 must not match');
});

test('legacyIsDuplicate: shared currency figure with otherwise different wording', () => {
  const result = legacyIsDuplicate(
    [candidate('Officials confirmed the bridge repair project will cost $450 million', 'evt_1')],
    'Local news reported the crossing overhaul carries a price tag of $450 million',
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.reason, 'shared_figure');
  assert.equal(result.matched_event_id, 'evt_1');
});

test('legacyIsDuplicate: asymmetry — overlap(a, b) != overlap(b, a) when a repeated word lands on different sides', () => {
  const withRepeat = 'budget budget budget shortfall';
  const withoutRepeat = 'analysis budget forecast outlook revenue spending';

  // Repeated word in the CANDIDATE (already indexed): counted 3x against the
  // incoming claim's deduped Set -> 3/max(6,4) = 0.5 -> match.
  const direction1 = legacyIsDuplicate([candidate(withRepeat, 'evt_1')], withoutRepeat);
  assert.equal(direction1.duplicate, true, 'repeat on the candidate side inflates the ratio to a match');

  // Same two claims, repeated word now in the INCOMING claim: keyWords dedupes
  // it to a Set of size 2 -> 1/max(2,6) = 0.167 -> no match.
  const direction2 = legacyIsDuplicate([candidate(withoutRepeat, 'evt_2')], withRepeat);
  assert.equal(direction2.duplicate, false, 'repeat on the incoming side does not inflate the ratio');
});

test('legacyIsDuplicate: two candidates tie on overlap ratio — the earliest-recorded one wins', () => {
  const shared = Array.from({ length: 20 }, (_, i) => `shrd${String(i + 1).padStart(3, '0')}`);
  const incoming = shared.join(' ');
  const candidate1 = [
    ...shared.slice(0, 7),
    ...Array.from({ length: 13 }, (_, i) => `uniqa${String(i + 1).padStart(3, '0')}`),
  ].join(' ');
  const candidate2 = [
    ...shared.slice(0, 7),
    ...Array.from({ length: 13 }, (_, i) => `uniqc${String(i + 1).padStart(3, '0')}`),
  ].join(' ');

  const result = legacyIsDuplicate(
    [candidate(candidate1, 'evt_first'), candidate(candidate2, 'evt_second')],
    incoming,
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.matched_event_id, 'evt_first', 'first-in-list candidate must win the tie');
});

test('legacyIsDuplicate: the QUIRK — different sub-4-digit figures collapse to the same key', () => {
  // '12' and '18' are both under the 4-character filter, so both claims reduce
  // to the identical normalized key despite naming different amounts. This is
  // the exact defect newIsDuplicate() fixes — see the paired test below.
  const result = legacyIsDuplicate(
    [candidate('The city budget shortfall grew to $12 million this year', 'evt_1')],
    'The city budget shortfall grew to $18 million this year',
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.reason, 'exact_key', 'the defect: different figures, same (broken) key');
});

// ── New algorithm ──────────────────────────────────────────────────────────────

test('newIsDuplicate: exact identity-key match', () => {
  const result = newIsDuplicate(
    [candidate('Unemployment fell to three point five percent last month', 'evt_1', 100)],
    'unemployment fell to three point five percent last month!!',
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.reason, 'exact_key');
  assert.equal(result.overlap_ratio, 1);
});

test('newIsDuplicate: word overlap boundary at Dice 0.5 matches, just under does not', () => {
  const shared = Array.from({ length: 20 }, (_, i) => `shrd${String(i + 1).padStart(3, '0')}`);
  const incoming = shared.join(' ');
  // Dice = 2*inter / (|A|+|B|). inter=10, |A|=|B|=20 -> 20/40 = 0.5 exactly.
  const atThreshold = [
    ...shared.slice(0, 10),
    ...Array.from({ length: 10 }, (_, i) => `uniqa${String(i + 1).padStart(3, '0')}`),
  ].join(' ');
  // inter=9 -> 18/40 = 0.45, just under.
  const belowThreshold = [
    ...shared.slice(0, 9),
    ...Array.from({ length: 11 }, (_, i) => `uniqb${String(i + 1).padStart(3, '0')}`),
  ].join(' ');

  const atResult = newIsDuplicate([candidate(atThreshold, 'evt_at')], incoming);
  assert.equal(atResult.duplicate, true, 'Dice of exactly 0.5 must match (>= is inclusive)');
  assert.equal(atResult.reason, 'word_overlap');
  assert.equal(atResult.overlap_ratio, 0.5);

  const belowResult = newIsDuplicate([candidate(belowThreshold, 'evt_below')], incoming);
  assert.equal(belowResult.duplicate, false, 'Dice of 0.45 must not match');
});

test('newIsDuplicate: symmetric overlap — swapping which claim is "new" does not change the outcome', () => {
  const withRepeat = 'budget budget budget shortfall analysis';
  const withoutRepeat = 'analysis budget forecast outlook revenue spending';

  const direction1 = newIsDuplicate([candidate(withRepeat, 'evt_1')], withoutRepeat);
  const direction2 = newIsDuplicate([candidate(withoutRepeat, 'evt_2')], withRepeat);
  assert.equal(
    direction1.duplicate,
    direction2.duplicate,
    'Dice overlap must not depend on which side is "incoming" vs "candidate"',
  );
});

test('newIsDuplicate: fixes the QUIRK — different figures no longer collapse to the same identity key', () => {
  const result = newIsDuplicate(
    [candidate('The city budget shortfall grew to $12 million this year', 'evt_1')],
    'The city budget shortfall grew to $18 million this year',
  );
  assert.equal(result.duplicate, false, '$12 million and $18 million are different figures, not a duplicate');
});

test('newIsDuplicate: fixes the canonical false positive — senate/house, passed/rejected, broadband/hospital', () => {
  const result = newIsDuplicate(
    [candidate('The senate passed a bipartisan bill funding rural broadband expansion', 'evt_1')],
    'The house rejected a bipartisan bill funding rural hospital expansion',
  );
  assert.equal(result.duplicate, false, 'discriminator-conflict veto must override the dense shared boilerplate');
});

test('newIsDuplicate: discriminator terms that are SYNONYMS do not veto each other', () => {
  // 'fell' and 'dropped' are both "down" — an earlier, buggier version of the
  // discriminator axis treated any two different terms in one flat set as
  // opposites, which wrongly vetoed this genuine duplicate.
  const result = newIsDuplicate(
    [candidate("Last year's poverty rate dropped to 11.5 percent", 'evt_1')],
    'The poverty rate fell to 11.5 percent last year',
  );
  assert.equal(result.duplicate, true, "'fell' and 'dropped' are synonyms, not a discriminator conflict");
});

test('newIsDuplicate: shared currency figure with otherwise different wording', () => {
  const result = newIsDuplicate(
    [candidate('Officials confirmed the bridge repair project will cost $450 million', 'evt_1')],
    'Local news reported the crossing overhaul carries a price tag of $450 million',
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.reason, 'shared_figure');
});

test('newIsDuplicate: two candidates tie on overlap ratio — the earliest-recorded one wins', () => {
  const shared = Array.from({ length: 20 }, (_, i) => `shrd${String(i + 1).padStart(3, '0')}`);
  const incoming = shared.join(' ');
  const candidate1 = [
    ...shared.slice(0, 10),
    ...Array.from({ length: 10 }, (_, i) => `uniqa${String(i + 1).padStart(3, '0')}`),
  ].join(' ');
  const candidate2 = [
    ...shared.slice(0, 10),
    ...Array.from({ length: 10 }, (_, i) => `uniqc${String(i + 1).padStart(3, '0')}`),
  ].join(' ');

  const result = newIsDuplicate(
    [candidate(candidate1, 'evt_first'), candidate(candidate2, 'evt_second')],
    incoming,
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.overlap_ratio, 0.5);
  assert.equal(result.matched_event_id, 'evt_first', 'first-in-list candidate must win the tie');
});

// ── DedupIndexStore — basic match kinds (SQLite-backed, exercises the new algorithm) ─

test('check: exact identity-key match', () => {
  const idx = new DedupIndexStore(':memory:');
  idx.record('ses_A', 'evt_1', 'Unemployment fell to three point five percent last month', 100);

  const result = idx.check(
    'ses_A',
    'unemployment fell to three point five percent last month!!',
    150,
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.reason, 'exact_key');
  assert.equal(result.matched_event_id, 'evt_1');
  assert.equal(result.matched_media_ts, 100);
  assert.equal(result.overlap_ratio, 1);
  idx.close();
});

test('check: shared currency figure with otherwise different wording', () => {
  const idx = new DedupIndexStore(':memory:');
  idx.record(
    'ses_A',
    'evt_1',
    'Officials confirmed the bridge repair project will cost $450 million',
    100,
  );
  const result = idx.check(
    'ses_A',
    'Local news reported the crossing overhaul carries a price tag of $450 million',
    150,
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.reason, 'shared_figure');
  assert.equal(result.matched_event_id, 'evt_1');
  idx.close();
});

test('check: different claims sharing vocabulary are correctly NOT matched', () => {
  const idx = new DedupIndexStore(':memory:');
  idx.record(
    'ses_A',
    'evt_1',
    'The senator claims unemployment fell significantly last quarter across every state',
    100,
  );
  const result = idx.check(
    'ses_A',
    'The mayor claims downtown parking fees increased significantly after last year vote',
    150,
  );
  assert.equal(result.duplicate, false);
  idx.close();
});

test('check: the canonical false positive stays fixed through the SQLite-backed path', () => {
  const idx = new DedupIndexStore(':memory:');
  idx.record(
    'ses_A',
    'evt_1',
    'The senate passed a bipartisan bill funding rural broadband expansion',
    100,
  );
  const result = idx.check(
    'ses_A',
    'The house rejected a bipartisan bill funding rural hospital expansion',
    150,
  );
  assert.equal(result.duplicate, false);
  idx.close();
});

test('check: returns no match, not an error, when the index is empty (§5)', () => {
  const idx = new DedupIndexStore(':memory:');
  const result = idx.check('ses_A', 'Any claim at all', 100);
  assert.deepEqual(result, { duplicate: false });
  idx.close();
});

// ── Media-time windowing (the critical departure from the extension) ─────────

test('check: media-time window — 201s ago does not match, 199s ago does', () => {
  const idx = new DedupIndexStore(':memory:');
  const claim = 'Unemployment fell to three point five percent last month';
  idx.record('ses_A', 'evt_1', claim, 1000);

  const tooOld = idx.check('ses_A', claim, 1000 + 201);
  assert.equal(tooOld.duplicate, false, 'a claim 201s in the past (media time) must fall out of the window');

  const stillFresh = idx.check('ses_A', claim, 1000 + 199);
  assert.equal(stillFresh.duplicate, true, 'a claim 199s in the past (media time) must still be in the window');

  idx.close();
});

test('check: wall clock is never consulted — media_ts values far from any real Date.now() still work', () => {
  // Date.now() right now is on the order of 1.8e12 (ms since epoch). If check()
  // secretly used Date.now() anywhere instead of atMediaTs, windowing against these
  // tiny, arbitrary media_ts values (seconds, not epoch ms, and nowhere near the
  // real clock) would either always match (unbounded window) or never match
  // (window computed against the wrong magnitude entirely). Neither is what we see.
  assert.ok(Date.now() > 1_700_000_000_000, 'sanity: real wall clock is nowhere near these media_ts values');

  const idx = new DedupIndexStore(':memory:');
  const claim = 'Unemployment fell to three point five percent last month';
  idx.record('ses_A', 'evt_1', claim, 5);

  const withinWindow = idx.check('ses_A', claim, 200); // 195s later in media time
  assert.equal(withinWindow.duplicate, true);

  const outsideWindow = idx.check('ses_A', claim, 5 + 200 + 1); // 201s later in media time
  assert.equal(outsideWindow.duplicate, false);

  idx.close();
});

// ── Session scoping ───────────────────────────────────────────────────────────

test('check: a claim recorded in one session never matches in another (rule 20)', () => {
  const idx = new DedupIndexStore(':memory:');
  idx.record('ses_A', 'evt_1', 'Unemployment fell to three point five percent last month', 100);

  const result = idx.check('ses_B', 'Unemployment fell to three point five percent last month', 150);
  assert.equal(result.duplicate, false);
  idx.close();
});

// ── Suppressed claims are indexed (rule 22) ───────────────────────────────────

test('record: indexes a claim unconditionally — record() carries no outcome, so a "suppressed" claim is indexed exactly like any other', () => {
  const idx = new DedupIndexStore(':memory:');
  // record()'s signature has no outcome parameter at all: whatever the caller
  // decided (aired, aired_marked, suppressed), it calls record() the same way.
  idx.record('ses_A', 'evt_suppressed', 'The moon landing was faked by the government', 100);

  const result = idx.check('ses_A', 'The moon landing was faked by the government', 150);
  assert.equal(result.duplicate, true);
  assert.equal(result.matched_event_id, 'evt_suppressed');
  idx.close();
});

// ── Tie-break ordering (§5: first match wins, order by seq) ──────────────────

test('check: two candidates tie on overlap ratio — the earliest-recorded one wins', () => {
  const shared = Array.from({ length: 20 }, (_, i) => `shrd${String(i + 1).padStart(3, '0')}`);
  const incoming = shared.join(' ');
  const candidate1 = [
    ...shared.slice(0, 10),
    ...Array.from({ length: 10 }, (_, i) => `uniqa${String(i + 1).padStart(3, '0')}`),
  ].join(' '); // Dice 0.5
  const candidate2 = [
    ...shared.slice(0, 10),
    ...Array.from({ length: 10 }, (_, i) => `uniqc${String(i + 1).padStart(3, '0')}`),
  ].join(' '); // also Dice 0.5 — genuine tie with candidate1

  const idx = new DedupIndexStore(':memory:');
  idx.record('ses_A', 'evt_first', candidate1, 100); // recorded first (earlier seq)
  idx.record('ses_A', 'evt_second', candidate2, 110); // recorded second

  const result = idx.check('ses_A', incoming, 150);
  assert.equal(result.duplicate, true);
  assert.equal(result.overlap_ratio, 0.5);
  assert.equal(result.matched_event_id, 'evt_first', 'first-recorded candidate must win the tie');
  idx.close();
});

// ── Restart survival (rule 21, acceptance 5) ──────────────────────────────────

test('the index survives a process restart: close and reopen against the same database file', () => {
  const dbPath = join(tmpdir(), `dedup-restart-${randomUUID()}.sqlite`);
  try {
    const first = new DedupIndexStore(dbPath);
    first.record('ses_A', 'evt_1', 'Unemployment fell to three point five percent last month', 100);
    first.close();

    // A brand-new instance — nothing in process memory carries over. If this were
    // still an in-process Map (like the extension's recentClaims), this would
    // always report no match, which is exactly the bug rule 21 exists to fix.
    const reopened = new DedupIndexStore(dbPath);
    const result = reopened.check(
      'ses_A',
      'Unemployment fell to three point five percent last month',
      150,
    );
    assert.equal(result.duplicate, true);
    assert.equal(result.matched_event_id, 'evt_1');
    reopened.close();
  } finally {
    rmSync(dbPath, { force: true });
  }
});

// ── rebuild() ──────────────────────────────────────────────────────────────────

test('rebuild: recomputing from a log slice reproduces what live record() calls would have produced', () => {
  const sessionId = 'ses_REBUILD';
  const claimA = 'Unemployment fell to three point five percent last month';
  const claimB = 'Officials confirmed the bridge repair project will cost $450 million';

  const live = new DedupIndexStore(':memory:');
  live.record(sessionId, 'evt_1', claimA, 100);
  live.record(sessionId, 'evt_2', claimB, 300);
  const liveResult = live.check(sessionId, claimA, 150);
  live.close();

  const events: Envelope[] = [
    makeVerdictEvent(sessionId, claimB, 300, { id: 'evt_2', seq: 2 }),
    makeVerdictEvent(sessionId, claimA, 100, { id: 'evt_1', seq: 1 }), // out of order on purpose
    // A verdict from a different session must not leak in.
    makeVerdictEvent('ses_OTHER', 'Unrelated claim from another session entirely', 100, {
      id: 'evt_other',
      seq: 1,
    }),
  ];

  const rebuilt = new DedupIndexStore(':memory:');
  rebuilt.rebuild(sessionId, events);
  const rebuiltResult = rebuilt.check(sessionId, claimA, 150);

  assert.deepEqual(rebuiltResult, liveResult);
  assert.equal(
    rebuilt.check('ses_OTHER', 'Unrelated claim from another session entirely', 100).duplicate,
    false,
    'rebuild(sessionId, events) must not index events belonging to another session',
  );
  rebuilt.close();
});

// ── Full fixture set — the new algorithm evaluated against ground truth ──────
//
// Unlike the old parity test this replaces, this does NOT assert the new
// algorithm gets every pair right. The fixture's `duplicate` field is a human
// judgment call, not a record of what the algorithm outputs (see dedup-eval.ts's
// header) — a purely lexical matcher is not expected to be perfect, and
// DEDUP-TUNING.md documents exactly which categories still fail and why.
//
// What IS asserted, as a regression guard: the new algorithm's false-positive
// rate must be strictly lower than the legacy algorithm's on the same fixture,
// its recall must stay high (few false negatives — a missed duplicate only costs
// a redundant model call, not a silently dropped claim), and its overall accuracy
// must not regress below the legacy baseline. If someone tweaks the boilerplate
// list or a threshold in a way that quietly reintroduces the false positives this
// revisit fixed, this test is what catches it.

test('the new algorithm strictly reduces false positives vs. the legacy algorithm on the labelled fixture, without cratering recall', () => {
  const pairs = loadFixture();
  assert.ok(pairs.length >= 60, `fixture must have at least 60 pairs, has ${pairs.length}`);

  const legacy = evaluateAlgorithm('legacy', pairs, legacyMatch);
  const next = evaluateAlgorithm('new', pairs, newMatch);

  assert.ok(
    next.falsePositive < legacy.falsePositive,
    `expected fewer false positives than legacy (legacy=${legacy.falsePositive}, new=${next.falsePositive})`,
  );
  assert.ok(
    next.falsePositiveRate <= 0.3,
    `new false-positive rate too high: ${(next.falsePositiveRate * 100).toFixed(1)}%`,
  );
  assert.ok(
    next.recall >= 0.9,
    `new algorithm's recall regressed too far: ${(next.recall * 100).toFixed(1)}%`,
  );
  assert.ok(
    next.accuracy >= legacy.accuracy,
    `new algorithm's overall accuracy (${next.accuracy}) must not be worse than legacy's (${legacy.accuracy})`,
  );

  // The canonical false positive this revisit targets must be fixed.
  const senateHouseIndex = pairs.findIndex((p) => p.a.includes('senate passed'));
  assert.ok(senateHouseIndex >= 0, 'fixture must still contain the senate/house pair');
  assert.ok(
    !next.falsePositiveIndices.includes(senateHouseIndex),
    'the senate/house pair must no longer be a false positive',
  );
});

// Sanity check that dedup-eval.ts's loader reads the same file this test file does
// (both resolve fixtures/record/claim-pairs.json relative to their own module URL).
test('dedup-eval.ts loads the same fixture file as this test file', () => {
  assert.deepEqual(loadEvalFixture(), loadFixture());
});

// ── Performance (§6: check() <= 50ms) ─────────────────────────────────────────

test('check() responds within 50ms against a realistically-sized index (a few thousand claims)', () => {
  const idx = new DedupIndexStore(':memory:');
  const sessionId = 'ses_SCALE';

  // Spread claims across a full 3-hour session (10,800s) so most rows sit outside
  // any single check()'s 200s window — this is what the media_ts index exists to
  // exploit. A naive full-table scan per check is the obvious way to blow the
  // budget; this test exists to catch exactly that regression.
  const TOTAL_CLAIMS = 5000;
  for (let i = 0; i < TOTAL_CLAIMS; i++) {
    const mediaTs = (i / TOTAL_CLAIMS) * 10_800;
    const claim = `Claim number ${i} about topic area ${i % 200} with figure $${i} thousand attached`;
    idx.record(sessionId, `evt_${i}`, claim, mediaTs);
  }

  // Check near the end of the session, where the 200s window still has to scan a
  // realistic cluster of recent candidates.
  const checkedAt = 10_000;
  const start = performance.now();
  const result = idx.check(sessionId, 'A brand new claim never seen before in this session', checkedAt);
  const elapsedMs = performance.now() - start;

  assert.equal(result.duplicate, false);
  assert.ok(elapsedMs <= 50, `check() took ${elapsedMs.toFixed(2)}ms, must be <= 50ms`);

  idx.close();
});
