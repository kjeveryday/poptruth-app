import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { legacyResolveDismissivePronouns, resolveDismissivePronouns } from './pronouns.ts';

// Cases ported directly from the behaviors service-worker-ex.js's
// resolveDismissivePronouns() was written to handle. None of these true
// positives contain a quote, a competing named referent, or a "charged $N"
// construction, so the guarded resolveDismissivePronouns() is expected to
// produce byte-identical output to the legacy port on every one of them —
// see "guards never change true-positive output" below for that assertion.

test('returns text unchanged when there is no opponent to resolve against', () => {
  const text = 'coming from someone who has never told the truth';
  assert.equal(resolveDismissivePronouns(text, 'Alice', null), text);
});

test('resolves "coming from someone who"', () => {
  const out = resolveDismissivePronouns('That is rich, coming from someone who lied.', 'Alice', 'Bob');
  assert.match(out, /coming from Bob who lied/);
});

test('resolves "said by someone who"', () => {
  const out = resolveDismissivePronouns('That was said by someone who has no record.', 'Alice', 'Bob');
  assert.match(out, /said by Bob who has no record/);
});

test('resolves "from a man/woman/guy/person who"', () => {
  assert.match(
    resolveDismissivePronouns('advice from a man who never held office', 'Alice', 'Bob'),
    /from Bob who never held office/,
  );
  assert.match(
    resolveDismissivePronouns('advice from a woman who never held office', 'Alice', 'Bob'),
    /from Bob who never held office/,
  );
  assert.match(
    resolveDismissivePronouns('advice from a guy who never held office', 'Alice', 'Bob'),
    /from Bob who never held office/,
  );
  assert.match(
    resolveDismissivePronouns('advice from a person who never held office', 'Alice', 'Bob'),
    /from Bob who never held office/,
  );
});

test('resolves bare "from him/her/them"', () => {
  assert.match(resolveDismissivePronouns("I don't need advice from him.", 'Alice', 'Bob'), /from Bob\./);
  assert.match(resolveDismissivePronouns("I don't need advice from her.", 'Alice', 'Bob'), /from Bob\./);
  assert.match(resolveDismissivePronouns("I don't need advice from them.", 'Alice', 'Bob'), /from Bob\./);
});

test('does not touch "from him" inside a longer word boundary mismatch', () => {
  // \bfrom him\b should not fire on "fromhim" or "from himself" differently —
  // sanity check the word boundaries are doing their job, not a real
  // extension case but cheap insurance on a ported regex.
  const out = resolveDismissivePronouns('the gift is from himself, not from him', 'Alice', 'Bob');
  // "from himself" is untouched; "from him" at the end is rewritten.
  assert.match(out, /gift is from himself, not from Bob/);
});

test('resolves "that\'s rich coming from"', () => {
  const out = resolveDismissivePronouns("That's rich coming from you.", 'Alice', 'Bob');
  assert.match(out, /that's rich coming from Bob,/i);
});

test('resolves "you\'ve been found liable" / "you were found liable"', () => {
  assert.match(
    resolveDismissivePronouns("you've been found liable for fraud", 'Alice', 'Bob'),
    /Bob has been found liable for fraud/,
  );
  assert.match(
    resolveDismissivePronouns('you were found liable for fraud', 'Alice', 'Bob'),
    /Bob was found liable for fraud/,
  );
});

test('resolves second-person legal language, tense follows "were" vs everything else', () => {
  assert.match(
    resolveDismissivePronouns('you were prosecuted for this', 'Alice', 'Bob'),
    /Bob was prosecuted for this/,
  );
  assert.match(
    resolveDismissivePronouns("you've been convicted of that", 'Alice', 'Bob'),
    /Bob has been convicted of that/,
  );
  assert.match(
    resolveDismissivePronouns('you have been indicted twice', 'Alice', 'Bob'),
    /Bob has been indicted twice/,
  );
  assert.match(
    resolveDismissivePronouns('you got arrested last year', 'Alice', 'Bob'),
    /Bob has been arrested last year/,
  );
  assert.match(
    resolveDismissivePronouns('you are charged with a crime', 'Alice', 'Bob'),
    /Bob has been charged with a crime/,
  );
  assert.match(
    resolveDismissivePronouns('you were impeached for that', 'Alice', 'Bob'),
    /Bob was impeached for that/,
  );
});

test('resolves third-person he/she with legal language', () => {
  assert.match(resolveDismissivePronouns('he was convicted last year', 'Alice', 'Bob'), /Bob was convicted last year/);
  assert.match(
    resolveDismissivePronouns('she has been indicted twice', 'Alice', 'Bob'),
    /Bob has been indicted twice/,
  );
  assert.match(
    resolveDismissivePronouns('he have been charged before', 'Alice', 'Bob'),
    /Bob have been charged before/,
  );
  assert.match(
    resolveDismissivePronouns('she were found liable in court', 'Alice', 'Bob'),
    /Bob were found liable in court/,
  );
});

test('leaves ordinary third-person language untouched when it is not the legal pattern', () => {
  const text = 'he said the economy is strong';
  assert.equal(resolveDismissivePronouns(text, 'Alice', 'Bob'), text);
});

test('matches are case-insensitive, though the replacement text is always lowercase (ported behavior)', () => {
  // The regex is case-insensitive so it fires regardless of input casing, but
  // the replacement template itself is a literal lowercase string — same as
  // the original. Documenting the actual behavior rather than an idealized one.
  const out = resolveDismissivePronouns('COMING FROM SOMEONE WHO lied', 'Alice', 'Bob');
  assert.equal(out, 'coming from Bob who lied');
});

test('applies each matching pattern in sequence, including an overlapping pair (ported behavior)', () => {
  // "coming from someone who" and "that's rich coming from" both match this
  // input, and the patterns run in the same fixed order as the original —
  // the first substitution already inserted "Bob" by the time the second
  // pattern matches the (now-rewritten) prefix, producing a doubled "Bob, Bob".
  // This is a faithful port of the original's regex-chain behavior, not a bug
  // introduced here: verifying it stays exactly this way is the point.
  const out = resolveDismissivePronouns(
    "That's rich coming from someone who was convicted last year.",
    'Alice',
    'Bob',
  );
  assert.equal(out, "that's rich coming from Bob, Bob who was convicted last year.");
});

test('speakerLabel is accepted but does not affect the output (parity with the original signature)', () => {
  const a = resolveDismissivePronouns('coming from someone who lied', 'Alice', 'Bob');
  const b = resolveDismissivePronouns('coming from someone who lied', null, 'Bob');
  const c = resolveDismissivePronouns('coming from someone who lied', 'SomeoneElse', 'Bob');
  assert.equal(a, b);
  assert.equal(b, c);
});

// ── legacyResolveDismissivePronouns is retained and comparable ──────────────
//
// Same pattern dedup.ts uses for legacyIsDuplicate: the original, unguarded
// port stays exported and tested on its own, so the before/after comparison
// below is honest and re-runnable rather than a one-time claim.

test('legacyResolveDismissivePronouns is the original unguarded behavior — no quote/name/money awareness', () => {
  const quoted = 'The moderator read: "coming from someone who has flip-flopped twice."';
  assert.match(
    legacyResolveDismissivePronouns(quoted, 'Alice', 'Bob'),
    /coming from Bob who/,
    'legacy rewrites inside quotes — this is exactly the defect the guarded version fixes',
  );

  const competingName = "I already spoke with Newt Gingrich, and I don't need advice from him.";
  assert.match(
    legacyResolveDismissivePronouns(competingName, 'Alice', 'Bob'),
    /from Bob\./,
    'legacy has no competing-referent awareness',
  );

  const moneyCharge = 'You were charged $75 for a service you never received.';
  assert.match(
    legacyResolveDismissivePronouns(moneyCharge, 'Alice', 'Bob'),
    /Bob was charged \$75/,
    'legacy treats a billing fee the same as a criminal charge',
  );
});

test('legacyResolveDismissivePronouns and resolveDismissivePronouns agree on every true positive', () => {
  // The critical non-regression check: the guards must not change behavior on
  // the cases the function is supposed to fire on. Pulled from the fixture so
  // this stays in sync with pronoun-substitutions.json rather than drifting.
  const fixture = loadFixture();
  const truePositives = fixture.cases.filter((c) => c.category === 'true_positive');
  assert.ok(truePositives.length >= 11, 'expected at least one true-positive case per pattern branch');

  for (const c of truePositives) {
    const legacyOut = legacyResolveDismissivePronouns(c.input, c.speaker_label, c.opponent_label);
    const newOut = resolveDismissivePronouns(c.input, c.speaker_label, c.opponent_label);
    assert.equal(
      newOut,
      legacyOut,
      `[${c.id}] guards must not change output on a true positive (legacy: "${legacyOut}", new: "${newOut}")`,
    );
  }
});

// ── Fixture-driven cases ──────────────────────────────────────────────────────

interface FixtureCase {
  id: string;
  category: 'true_positive' | 'false_positive' | 'edge_case';
  speaker_label: string | null;
  opponent_label: string | null;
  input: string;
  expect_legacy: 'rewrite' | 'unchanged';
  expect_new: 'rewrite' | 'unchanged';
  rewritten_contains?: string;
  fixed_by_guard?: boolean;
  why: string;
}

interface Fixture {
  version: number;
  description: string;
  cases: FixtureCase[];
}

function loadFixture(): Fixture {
  const path = new URL('../../fixtures/verdict/pronoun-substitutions.json', import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8')) as Fixture;
}

function assertOutcome(
  actual: string,
  input: string,
  expected: 'rewrite' | 'unchanged',
  rewrittenContains: string | undefined,
  label: string,
): void {
  if (expected === 'unchanged') {
    assert.equal(actual, input, `[${label}] expected unchanged output`);
  } else {
    assert.notEqual(actual, input, `[${label}] expected a rewrite but text was unchanged`);
    if (rewrittenContains) {
      assert.ok(
        actual.includes(rewrittenContains),
        `[${label}] expected output to contain "${rewrittenContains}", got "${actual}"`,
      );
    }
  }
}

test('every fixture case: legacy algorithm matches its labelled expectation', () => {
  const fixture = loadFixture();
  for (const c of fixture.cases) {
    const out = legacyResolveDismissivePronouns(c.input, c.speaker_label, c.opponent_label);
    assertOutcome(out, c.input, c.expect_legacy, c.rewritten_contains, `legacy/${c.id}`);
  }
});

test('every fixture case: guarded algorithm matches its labelled expectation', () => {
  const fixture = loadFixture();
  for (const c of fixture.cases) {
    const out = resolveDismissivePronouns(c.input, c.speaker_label, c.opponent_label);
    assertOutcome(out, c.input, c.expect_new, c.rewritten_contains, `new/${c.id}`);
  }
});

// ── False-substitution rate ───────────────────────────────────────────────────
//
// The headline number the task asks for. A false substitution here is a
// false_positive-category fixture case where the function actually performed
// a rewrite — exactly the "wrong name airs" failure mode the finding is
// about. Printed with console.log so it shows up in `node --test` output,
// not just asserted silently.

test('false-substitution rate: measured before and after, printed and asserted improved', () => {
  const fixture = loadFixture();
  const falsePositives = fixture.cases.filter((c) => c.category === 'false_positive');
  assert.ok(falsePositives.length >= 10, 'the finding calls false positives the cases that matter most');

  let legacyFalseSubs = 0;
  let newFalseSubs = 0;

  for (const c of falsePositives) {
    const legacyOut = legacyResolveDismissivePronouns(c.input, c.speaker_label, c.opponent_label);
    const newOut = resolveDismissivePronouns(c.input, c.speaker_label, c.opponent_label);
    if (legacyOut !== c.input) legacyFalseSubs++;
    if (newOut !== c.input) newFalseSubs++;
  }

  const legacyRate = legacyFalseSubs / falsePositives.length;
  const newRate = newFalseSubs / falsePositives.length;

  // eslint-disable-next-line no-console
  console.log(
    `[pronouns] false-substitution rate over ${falsePositives.length} false-positive fixture cases: ` +
      `legacy ${(legacyRate * 100).toFixed(1)}% (${legacyFalseSubs}/${falsePositives.length}) -> ` +
      `guarded ${(newRate * 100).toFixed(1)}% (${newFalseSubs}/${falsePositives.length})`,
  );

  // Legacy has zero guards, so it should be at (or very near) 100% — every
  // false-positive fixture case matches one of the eleven patterns by
  // construction.
  assert.equal(legacyFalseSubs, falsePositives.length, 'legacy is expected to rewrite every false-positive case');

  // The guarded version must be a real, measured improvement, not a wash —
  // but it is explicitly NOT required to reach zero: three fixture cases are
  // documented residual gaps (fixed_by_guard: false) that need real
  // coreference resolution, which is out of scope per the PRD.
  assert.ok(
    newRate < legacyRate,
    `guarded resolveDismissivePronouns() must reduce the false-substitution rate (legacy ${legacyRate}, new ${newRate})`,
  );

  const residualCount = falsePositives.filter((c) => c.fixed_by_guard === false).length;
  assert.equal(
    newFalseSubs,
    residualCount,
    'every remaining false substitution after the fix should be one of the documented residual gaps, no more, no fewer',
  );
});

// ── "When in doubt, do not substitute" bias ──────────────────────────────────

test('ambiguous multi-candidate referent: guarded version does not guess, legacy does', () => {
  const fixture = loadFixture();
  const ambiguous = fixture.cases.find((c) => c.id === 'edge-multiple-candidate-referents');
  assert.ok(ambiguous, 'expected the multiple-candidate-referents fixture case to exist');

  const legacyOut = legacyResolveDismissivePronouns(ambiguous!.input, ambiguous!.speaker_label, ambiguous!.opponent_label);
  const newOut = resolveDismissivePronouns(ambiguous!.input, ambiguous!.speaker_label, ambiguous!.opponent_label);

  assert.notEqual(legacyOut, ambiguous!.input, 'legacy blindly picks the opponent even though a third party is also named');
  assert.equal(newOut, ambiguous!.input, 'guarded version treats a genuinely ambiguous referent as reason not to substitute');
});

test('opponent already named nearby is confirmation, not ambiguity — the guard does not over-suppress', () => {
  const fixture = loadFixture();
  const confirmed = fixture.cases.find((c) => c.id === 'edge-opponent-name-already-present');
  assert.ok(confirmed, 'expected the opponent-already-present fixture case to exist');

  const newOut = resolveDismissivePronouns(confirmed!.input, confirmed!.speaker_label, confirmed!.opponent_label);
  assert.notEqual(newOut, confirmed!.input, 'the opponent naming themselves earlier must not veto a legitimate rewrite');
  assert.ok(newOut.includes(confirmed!.rewritten_contains ?? ''));
});

// ── Deletion verification (acceptance 9 & 10, scoped to this track's owned files) ──

test('deletions: fast-pass.ts and pronouns.ts carry no lexical or inversion symbols', () => {
  for (const file of ['fast-pass.ts', 'pronouns.ts']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const symbol of [
      'HEDGING_WORDS',
      'CERTAINTY_WORDS',
      'FILLER_WORDS',
      'EMOTIONAL_WORDS',
      'EXCLUSIVE_WORDS',
      'FP_SINGULAR',
      'extractLexical',
      'buildLexicalSummary',
      'isInversion',
      'not harris',
      'not trump',
    ]) {
      assert.ok(!src.toLowerCase().includes(symbol.toLowerCase()), `${file} must not contain "${symbol}"`);
    }
  }
});

// ── The speaker is the "opponent": refuse rather than name the speaker ───────

test('when the speaker IS the opponent label, nothing is rewritten (would put the speaker\'s own name on the accusation)', () => {
  const text = 'You were convicted last year, and it is rich coming from someone who lied.';
  assert.equal(resolveDismissivePronouns(text, 'Bob', 'Bob'), text);
  // Control: the same text from the other side is still resolved.
  assert.notEqual(resolveDismissivePronouns(text, 'Alice', 'Bob'), text);
});
