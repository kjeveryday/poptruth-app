// ── Tests: record-context balance ────────────────────────────────────────────
//
// Covers context-track.md §4.6, §4.9, §5, and acceptance 6/7/10/12 (12 is a
// human-judgment test — see BALANCE.md for how to run it; nothing here
// automates it). Uses the real `MediaTimeBalanceLedger` throughout — no fakes
// needed, since the whole point of this file is that the ledger has no
// external dependencies (no clock, no bus, no store) beyond the media_ts the
// caller supplies.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import type { Envelope } from '../core/envelope.ts';
import { BALANCE_MAX_DIFFERENCE, BALANCE_SESSION_MAX_DIFFERENCE, BALANCE_WINDOW_S } from './types.ts';
import {
  MediaTimeBalanceLedger,
  createBalanceLedger,
  fallbackFor,
  balanceSuppressedDefect,
  computeBalanceRatio,
  getBalanceRatio,
  balanceSpread,
} from './balance.ts';
import type { EventLogStore, EventQuery, SessionListQuery, SessionSummary } from '../record/types.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, '..', '..', 'fixtures', 'context');

const RIVERA = 'spk_RIVERA00001';
const OKAFOR = 'spk_OKAFOR000001';

// ── Basic cap / windowing ────────────────────────────────────────────────────

describe('cap enforcement', () => {
  test('counts only aired bubbles, not suppressed ones', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);

    // Ten check()-only calls, never noteAired — none of them should move the
    // ratio, because check() alone must never consume budget.
    for (let i = 0; i < 10; i++) {
      ledger.check(RIVERA, i * 10);
    }

    assert.deepEqual(ledger.ratio(1000), { [RIVERA]: 0, [OKAFOR]: 0 });
  });

  test('a spread of exactly BALANCE_MAX_DIFFERENCE is allowed, one more is not', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);

    // Bring Rivera to BALANCE_MAX_DIFFERENCE ahead of Okafor (who stays at 0).
    for (let i = 0; i < BALANCE_MAX_DIFFERENCE; i++) {
      const outcome = ledger.check(RIVERA, i * 10);
      assert.equal(outcome.allowed, true, `airing #${i + 1} about Rivera should be allowed`);
      ledger.noteAired(RIVERA, i * 10);
    }
    assert.equal(ledger.ratio(50)[RIVERA], BALANCE_MAX_DIFFERENCE);

    // One more would make the spread BALANCE_MAX_DIFFERENCE + 1 — blocked.
    // Checked shortly after the entries above, well inside the trailing
    // window (unlike the ratio() check, this one IS windowed).
    const blocked = ledger.check(RIVERA, 50);
    assert.equal(blocked.allowed, false);
    if (!blocked.allowed) {
      assert.equal(blocked.reason, 'window_at_cap');
      assert.equal(blocked.subject_roster_id, RIVERA);
      assert.equal(blocked.spread, BALANCE_MAX_DIFFERENCE + 1);
    }

    // Airing about the underrepresented Okafor instead is fine.
    assert.equal(ledger.check(OKAFOR, 50).allowed, true);
  });

  test('at-cap participant suppressed until the window rolls', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    for (let i = 0; i < BALANCE_MAX_DIFFERENCE; i++) {
      ledger.noteAired(RIVERA, i);
    }
    assert.equal(ledger.check(RIVERA, 100).allowed, false, 'Rivera should be capped shortly after');

    // Okafor then catches up in CUMULATIVE terms (still well before
    // rolledOverTs below), so this test isolates the WINDOW bound's release
    // behavior from the session bound added in this revision — without this,
    // Rivera's cumulative count would sit permanently 2-ahead-of-0 (cumulative
    // never decays the way the window does), and the session bound would keep
    // Rivera capped even after the window legitimately rolls over. THAT case
    // — a participant staying capped for the rest of the session because the
    // session budget, not the window, is what's exhausted — is real and is
    // exactly what the dedicated "late-event silence" tests below cover; it
    // is deliberately not what this test is about.
    for (let i = 0; i < BALANCE_MAX_DIFFERENCE; i++) {
      ledger.noteAired(OKAFOR, 150 + i);
    }

    // Advance media time well past BALANCE_WINDOW_S — every prior entry for
    // BOTH participants rolls out of the trailing window, so the WINDOW cap
    // must release. The session cap does not block here either, because
    // Okafor's cumulative count caught up above, so the two participants'
    // whole-session totals never diverge by more than
    // BALANCE_SESSION_MAX_DIFFERENCE.
    const rolledOverTs = BALANCE_WINDOW_S + 1000;
    assert.equal(
      ledger.check(RIVERA, rolledOverTs).allowed,
      true,
      'once the window rolls past every prior entry, Rivera should no longer be capped',
    );
  });

  test('the least-represented participant is never blocked, even under an artificially skewed ledger', () => {
    // "Artificially capped" per acceptance 7 — push counts directly, bypassing
    // check(), to construct a state the live gate would never itself reach.
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    for (let i = 0; i < 50; i++) ledger.noteAired(RIVERA, i);
    // Okafor (0) is the global minimum — its own check must always pass.
    assert.equal(ledger.check(OKAFOR, 50).allowed, true);
  });
});

// ── Whole-session cap (decision, this revision) ─────────────────────────────
//
// §4.6 rule 20 as written bounds only the trailing BALANCE_WINDOW_S window;
// fixtures/context/balance-stress.json proved that a session can end
// meaningfully skewed (cumulative spread 3) while never exceeding the window
// cap at any instant, because early entries roll out of the window before
// later ones arrive. These tests cover the added BALANCE_SESSION_MAX_DIFFERENCE
// bound directly, independent of the stress fixture: that it actually blocks
// a case the window bound alone would allow, and that the two blocking
// reasons ('window_at_cap' vs 'session_at_cap') are distinguishable.

describe('session cap', () => {
  test('the session bound blocks a bubble the rolling window alone would allow', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);

    // Five early Rivera entries, all clustered near t=0. Okafor never airs.
    for (let i = 0; i < 5; i++) ledger.noteAired(RIVERA, i);

    // Move far enough past BALANCE_WINDOW_S that every one of those five
    // entries has rolled out of the trailing window — the WINDOW bound sees
    // a clean slate and would allow another Rivera bubble here.
    const farTs = BALANCE_WINDOW_S + 10_000;

    // Window bound alone (session disabled) says yes.
    const windowOnlyLedger = new MediaTimeBalanceLedger([RIVERA, OKAFOR], { sessionMaxDifference: Infinity });
    for (let i = 0; i < 5; i++) windowOnlyLedger.noteAired(RIVERA, i);
    assert.equal(
      windowOnlyLedger.check(RIVERA, farTs).allowed,
      true,
      'sanity check: the window bound alone should have released by now',
    );

    // The real, combined ledger still blocks — Rivera's whole-session
    // cumulative total (5) is more than BALANCE_SESSION_MAX_DIFFERENCE ahead
    // of Okafor's (0), and cumulative counts do not decay with media time.
    const outcome = ledger.check(RIVERA, farTs);
    assert.equal(outcome.allowed, false, 'the session bound should still block, even though the window has rolled over');
    if (!outcome.allowed) {
      assert.equal(outcome.reason, 'session_at_cap');
      assert.equal(outcome.subject_roster_id, RIVERA);
      assert.equal(outcome.spread, 6); // projected 6th Rivera bubble vs. Okafor's 0
    }
  });

  test('the two failure reasons are distinguishable: window_at_cap vs. session_at_cap', () => {
    // window_at_cap: a fresh, recent skew — cumulative and windowed counts
    // agree, so this is purely a trailing-window phenomenon.
    const windowCase = createBalanceLedger([RIVERA, OKAFOR]);
    for (let i = 0; i < BALANCE_MAX_DIFFERENCE; i++) windowCase.noteAired(RIVERA, i);
    const windowOutcome = windowCase.check(RIVERA, 50);
    if (windowOutcome.allowed) throw new Error('unreachable');
    assert.equal(windowOutcome.reason, 'window_at_cap');

    // session_at_cap: an old skew that has already rolled out of the window
    // (window bound alone would allow it — see the previous test) but whose
    // whole-session total is still too far ahead.
    const sessionCase = createBalanceLedger([RIVERA, OKAFOR]);
    for (let i = 0; i < 5; i++) sessionCase.noteAired(RIVERA, i);
    const sessionOutcome = sessionCase.check(RIVERA, BALANCE_WINDOW_S + 10_000);
    if (sessionOutcome.allowed) throw new Error('unreachable');
    assert.equal(sessionOutcome.reason, 'session_at_cap');

    // The two outcomes carry different reasons for the same kind of failure
    // shape — an operator reading these must be able to tell them apart.
    assert.notEqual(windowOutcome.reason, sessionOutcome.reason);

    // balanceSuppressedDefect's wording differs accordingly (part B).
    const windowDefect = balanceSuppressedDefect(windowOutcome, 'wages');
    const sessionDefect = balanceSuppressedDefect(sessionOutcome, 'wages');
    assert.match(windowDefect.detail, /trailing/);
    assert.match(windowDefect.detail, /rebalance/);
    assert.match(sessionDefect.detail, /whole-session/);
    assert.match(sessionDefect.detail, /will not rebalance/);
  });

  test('a spread of exactly BALANCE_SESSION_MAX_DIFFERENCE is allowed, one more is not', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    // Bring Rivera's cumulative total up to BALANCE_SESSION_MAX_DIFFERENCE
    // ahead of Okafor, spacing entries more than BALANCE_WINDOW_S apart so
    // the WINDOW bound never binds and only the session bound is under test.
    let t = 0;
    for (let i = 0; i < BALANCE_SESSION_MAX_DIFFERENCE; i++) {
      const outcome = ledger.check(RIVERA, t);
      assert.equal(outcome.allowed, true, `airing #${i + 1} about Rivera should be allowed`);
      ledger.noteAired(RIVERA, t);
      t += BALANCE_WINDOW_S + 100; // always outside the previous entry's window
    }

    // One more: the window bound alone would still allow it (every prior
    // entry is outside the trailing window at this t), but the session bound
    // must not.
    const outcome = ledger.check(RIVERA, t);
    assert.equal(outcome.allowed, false, `spread of ${BALANCE_SESSION_MAX_DIFFERENCE + 1} should not be allowed`);
    if (!outcome.allowed) {
      assert.equal(outcome.reason, 'session_at_cap');
      assert.equal(outcome.spread, BALANCE_SESSION_MAX_DIFFERENCE + 1);
    }
  });
});

// ── Media time, not wall clock ───────────────────────────────────────────────

describe('media time only', () => {
  test('behavior with far-future/unrelated media_ts values is deterministic', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    const farTs = 999_999_999; // nowhere near a real Date.now() epoch-seconds value
    for (let i = 0; i < BALANCE_MAX_DIFFERENCE; i++) {
      assert.equal(ledger.check(RIVERA, farTs + i).allowed, true);
      ledger.noteAired(RIVERA, farTs + i);
    }
    assert.equal(ledger.check(RIVERA, farTs + 100).allowed, false);
  });

  test('Date.now() is never consulted', () => {
    const originalNow = Date.now;
    Date.now = () => {
      throw new Error('MediaTimeBalanceLedger must never read the wall clock');
    };
    try {
      const ledger = createBalanceLedger([RIVERA, OKAFOR]);
      ledger.check(RIVERA, 12345);
      ledger.noteAired(RIVERA, 12345);
      ledger.check(RIVERA, 12345 + BALANCE_WINDOW_S);
      ledger.ratio(999999);
      ledger.reattribute(RIVERA, OKAFOR);
      fallbackFor(ledger, RIVERA, [OKAFOR], 12345);
    } finally {
      Date.now = originalNow;
    }
  });
});

// ── Fallback order (rule 21 / acceptance 7) ─────────────────────────────────

describe('fallback order', () => {
  test('an available underrepresented participant is preferred', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    for (let i = 0; i < BALANCE_MAX_DIFFERENCE; i++) ledger.noteAired(RIVERA, i);
    assert.equal(ledger.check(RIVERA, 100).allowed, false);

    // Okafor has a candidate available for this topic and is not capped.
    assert.equal(fallbackFor(ledger, RIVERA, [OKAFOR], 100), 'other_participant');
  });

  test('falls back to topic context when no other candidate is available (acceptance 7)', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    for (let i = 0; i < BALANCE_MAX_DIFFERENCE; i++) ledger.noteAired(RIVERA, i);
    assert.equal(ledger.check(RIVERA, 100).allowed, false);

    // The selection layer found no usable record-context candidate about
    // Okafor for the current topic — an empty candidate list, not a ledger
    // state. On the window bound alone, a true "both capped" ledger state
    // could not occur (the least-windowed-represented participant is never
    // blocked); this is the realistic manifestation of §5's "both
    // participants at the balance cap" edge case, and it must fall through
    // to topic_context, never to nothing. (A genuine both-blocked LEDGER
    // state can now occur once the session bound is in play — see the
    // "late-event silence" tests below — but `fallbackFor` handles that case
    // identically, by the same mechanism exercised here.)
    assert.equal(fallbackFor(ledger, RIVERA, [], 100), 'topic_context');
  });

  test('never returns "nothing" — that fork belongs to the caller', () => {
    const ledger = createBalanceLedger([RIVERA]); // inert, single participant
    const result = fallbackFor(ledger, RIVERA, [], 0);
    assert.notEqual(result, 'nothing');
    assert.equal(result, 'topic_context');
  });
});

// ── Late-event silence (known risk of the session cap, part C) ─────────────
//
// Adding a whole-session cap alongside the rolling window means the track
// can go quiet about a specific participant late in a long event, once their
// session budget is spent — unlike the window bound, this does not resolve
// itself before the session ends. §4.6 rule 21's fallback order still
// applies: record context about an underrepresented participant, then topic
// context, then nothing. These tests verify the track degrades to topic
// context — never silence — exactly as acceptance 7 requires, including in
// the genuinely new case this revision introduces: BOTH participants blocked
// at once (one by the window, one by the session cap).

describe('late-event silence (session cap risk / acceptance 7)', () => {
  test('a participant whose session budget is spent falls back to topic context, not silence', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    // Rivera's session budget is exhausted by a burst of early record
    // context; Okafor never receives any (mirrors the stress fixture, where
    // Okafor simply runs out of available candidates).
    for (let i = 0; i < 5; i++) ledger.noteAired(RIVERA, i);

    const lateTs = BALANCE_WINDOW_S + 10_000; // window has long since rolled over
    const outcome = ledger.check(RIVERA, lateTs);
    assert.equal(outcome.allowed, false, 'Rivera should still be blocked late in the event');
    if (!outcome.allowed) assert.equal(outcome.reason, 'session_at_cap');

    // No candidate exists for Okafor at this point in the fixture-mirroring
    // scenario (an empty candidate list, exactly as the selection layer
    // would report when retrieval found nothing usable about them).
    assert.equal(
      fallbackFor(ledger, RIVERA, [], lateTs),
      'topic_context',
      'must degrade to topic context, never silence',
    );
  });

  test('both participants can be genuinely blocked at once — fallbackFor still degrades to topic context, not silence', () => {
    // This is the concrete case the class doc comment on
    // MediaTimeBalanceLedger and BALANCE.md describe: the
    // least-windowed-represented participant and the
    // least-cumulative-represented participant need not be the same person,
    // so it is possible for EACH participant to be blocked by a DIFFERENT
    // one of the two bounds at the same instant — something that could never
    // happen under the window bound alone.
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);

    // Rivera: a large burst long ago, now fully rolled out of the window,
    // but still a heavy whole-session total.
    for (let i = 0; i < 20; i++) ledger.noteAired(RIVERA, i);

    // Okafor: a small, recent burst — light on cumulative total, but heavy
    // within the current trailing window.
    const recentBase = BALANCE_WINDOW_S + 10_000;
    for (let i = 0; i < 5; i++) ledger.noteAired(OKAFOR, recentBase + i);

    const atMediaTs = recentBase + 5;

    // Rivera: window bound has released (old entries rolled out), but the
    // session bound has not (cumulative total of 20 vs. Okafor's 5).
    const riveraOutcome = ledger.check(RIVERA, atMediaTs);
    assert.equal(riveraOutcome.allowed, false);
    if (!riveraOutcome.allowed) assert.equal(riveraOutcome.reason, 'session_at_cap');

    // Okafor: session bound would allow it (cumulative 5 vs. Rivera's 20 —
    // Okafor is the cumulative minimum), but the WINDOW bound blocks, because
    // Okafor's own recent burst is now far ahead of Rivera's windowed count
    // (which is 0, since all of Rivera's entries have rolled out).
    const okaforOutcome = ledger.check(OKAFOR, atMediaTs);
    assert.equal(okaforOutcome.allowed, false);
    if (!okaforOutcome.allowed) assert.equal(okaforOutcome.reason, 'window_at_cap');

    // Both are genuinely blocked — a state that could not occur under the
    // window bound alone. fallbackFor must still degrade to topic_context,
    // never silence and never a false 'other_participant'.
    assert.equal(fallbackFor(ledger, RIVERA, [OKAFOR], atMediaTs), 'topic_context');
    assert.equal(fallbackFor(ledger, OKAFOR, [RIVERA], atMediaTs), 'topic_context');
  });
});

// ── §5 edge cases ────────────────────────────────────────────────────────────

describe('§5 edge cases', () => {
  test('session with one participant: balance is inert under BOTH the window and session bounds', () => {
    const ledger = createBalanceLedger([RIVERA]);
    // 20 is far more than either BALANCE_MAX_DIFFERENCE or
    // BALANCE_SESSION_MAX_DIFFERENCE (2) — if `#inert()` did not short-circuit
    // BOTH `#checkWindow` and `#checkSession`, this loop would start failing
    // well before i reaches 20, for whichever bound isn't actually inert.
    for (let i = 0; i < 20; i++) {
      assert.equal(ledger.check(RIVERA, i * 10).allowed, true, `check #${i} should always be allowed`);
      ledger.noteAired(RIVERA, i * 10);
    }
    assert.equal(ledger.ratio(1000)[RIVERA], 20);
  });

  test('a ledger tracking zero participants is inert too', () => {
    const ledger = createBalanceLedger([]);
    assert.equal(ledger.check(RIVERA, 0).allowed, true);
  });
});

// ── Corrections (§4.9 rules 30-31 / acceptance 10) ──────────────────────────

describe('speaker.reassigned corrections', () => {
  test('reattribute retracts the aired bubble rather than recrediting the new subject', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    ledger.noteAired(RIVERA, 100);
    ledger.noteAired(RIVERA, 200);
    assert.deepEqual(ledger.ratio(200), { [RIVERA]: 2, [OKAFOR]: 0 });

    ledger.reattribute(RIVERA, OKAFOR);

    // Retracted, not recredited: Rivera loses one, Okafor gains none.
    assert.deepEqual(ledger.ratio(200), { [RIVERA]: 1, [OKAFOR]: 0 });
  });

  test('a retraction recomputes balance counts and can un-cap the participant', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    ledger.noteAired(RIVERA, 100);
    ledger.noteAired(RIVERA, 200);
    assert.equal(ledger.check(RIVERA, 250).allowed, false, 'Rivera should be capped before the correction');

    ledger.reattribute(RIVERA, OKAFOR);

    assert.equal(ledger.check(RIVERA, 250).allowed, true, 'the retraction should un-cap Rivera');
  });

  test('a retraction can un-cap a participant blocked specifically by the session bound (acceptance 10)', () => {
    // A burst of five early Rivera bubbles, all long since rolled out of the
    // trailing window by the time we check — this isolates the SESSION bound
    // (see the "session cap" describe block above for the same construction).
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    for (let i = 0; i < 5; i++) ledger.noteAired(RIVERA, i);
    const lateTs = BALANCE_WINDOW_S + 10_000;

    const before = ledger.check(RIVERA, lateTs);
    assert.equal(before.allowed, false, 'Rivera should still be capped — by the session bound — well after the window rolls over');
    if (!before.allowed) assert.equal(before.reason, 'session_at_cap');

    // Four corrections (e.g. four separate speaker.reassigned events, one
    // per mis-attributed bubble) bring Rivera's cumulative total down from 5
    // to 1, back within BALANCE_SESSION_MAX_DIFFERENCE of Okafor's 0.
    for (let i = 0; i < 4; i++) ledger.reattribute(RIVERA, OKAFOR);
    assert.deepEqual(ledger.ratio(lateTs), { [RIVERA]: 1, [OKAFOR]: 0 });

    const after = ledger.check(RIVERA, lateTs);
    assert.equal(after.allowed, true, 'the session bound should release once the retractions bring the cumulative spread back within bound');
  });

  test('reattribute on an empty ledger for that subject is a safe no-op', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    assert.doesNotThrow(() => ledger.reattribute(RIVERA, OKAFOR));
    assert.deepEqual(ledger.ratio(0), { [RIVERA]: 0, [OKAFOR]: 0 });
  });
});

// ── ratio() stability (rule 23) ──────────────────────────────────────────────

describe('ratio()', () => {
  test('is cumulative, not windowed, and stable at session end', () => {
    const ledger = createBalanceLedger([RIVERA, OKAFOR]);
    ledger.noteAired(RIVERA, 10);
    ledger.noteAired(OKAFOR, 20);

    assert.deepEqual(ledger.ratio(20), { [RIVERA]: 1, [OKAFOR]: 1 });

    // Querying long after the trailing window would have expired these
    // entries must NOT change the cumulative ratio.
    const farLater = 20 + BALANCE_WINDOW_S * 10;
    assert.deepEqual(ledger.ratio(farLater), { [RIVERA]: 1, [OKAFOR]: 1 });
  });

  test('windowedRatio DOES decay once entries roll out, unlike ratio()', () => {
    const ledger = new MediaTimeBalanceLedger([RIVERA, OKAFOR]);
    ledger.noteAired(RIVERA, 10);
    const farLater = 10 + BALANCE_WINDOW_S + 1;
    assert.equal(ledger.ratio(farLater)[RIVERA], 1);
    assert.equal(ledger.windowedRatio(farLater)[RIVERA], 0);
  });
});

// ── balanceSuppressedDefect (rule 22) ───────────────────────────────────────

test('balanceSuppressedDefect carries a legible, measurable reason', () => {
  const ledger = createBalanceLedger([RIVERA, OKAFOR]);
  for (let i = 0; i < BALANCE_MAX_DIFFERENCE; i++) ledger.noteAired(RIVERA, i);
  const outcome = ledger.check(RIVERA, 100);
  assert.equal(outcome.allowed, false);
  if (outcome.allowed) throw new Error('unreachable');

  const defect = balanceSuppressedDefect(outcome, 'federal minimum wage');
  assert.equal(defect.kind, 'balance_suppressed');
  assert.equal(defect.topic, 'federal minimum wage');
  assert.match(defect.detail, /spk_RIVERA00001/);
  assert.match(defect.detail, new RegExp(String(BALANCE_MAX_DIFFERENCE)));
});

// ── computeBalanceRatio / getBalanceRatio over the event log (rule 23) ──────

describe('computeBalanceRatio (recap surfacing)', () => {
  function envelope<T extends Envelope['type']>(
    overrides: Partial<Envelope> & Pick<Envelope, 'seq' | 'type' | 'payload'>,
  ): Envelope {
    return {
      v: 1,
      id: overrides.id ?? `evt_${overrides.type}_${overrides.seq}`,
      session_id: 'ses_TEST',
      emitted_at: '2026-07-30T20:00:00.000Z',
      media_ts: overrides.media_ts ?? overrides.seq,
      ...overrides,
    } as Envelope;
  }

  const roster = [
    { id: RIVERA, name: 'Rivera', role: 'participant' as const, bound_diarization_id: 0 },
    { id: OKAFOR, name: 'Okafor', role: 'participant' as const, bound_diarization_id: 1 },
  ];

  function sessionCreated(): Envelope {
    return envelope({
      seq: 1,
      type: 'session.created',
      payload: { title: 'Test', source_type: 'file', language: 'en', roster },
    });
  }

  function bubble(seq: number, id: string, kind: 'record_context' | 'topic_context', subject: string | null): Envelope {
    return envelope({
      seq,
      id,
      type: 'context.bubble',
      payload: {
        kind,
        subject_roster_id: subject,
        topic: 'wages',
        headline: 'h',
        detail: 'd',
        source: { url: 'https://example.org', publisher: 'example.org' },
        confidence: 0.8,
        relevance: 0.8,
      },
    });
  }

  function decision(seq: number, targetId: string, outcome: 'aired' | 'aired_marked' | 'suppressed' | 'vetoed' | 'killed'): Envelope {
    return envelope({
      seq,
      type: 'decision',
      payload: {
        target_id: targetId,
        track: 'context',
        outcome,
        confidence: 0.8,
        thresholds: { air: 0.6, suppress: 0.35 },
        auto: true,
        decided_at_media_ts: seq,
      },
    });
  }

  test('counts only aired/aired_marked record_context bubbles, zero-seeded from roster', () => {
    const events = [
      sessionCreated(),
      bubble(2, 'evt_B1', 'record_context', RIVERA),
      decision(3, 'evt_B1', 'aired'),
      bubble(4, 'evt_B2', 'record_context', RIVERA),
      decision(5, 'evt_B2', 'suppressed'), // never aired — must not count
      bubble(6, 'evt_B3', 'topic_context', null),
      decision(7, 'evt_B3', 'aired'), // exempt kind — must not count even though aired
      bubble(8, 'evt_B4', 'record_context', OKAFOR),
      decision(9, 'evt_B4', 'aired_marked'),
    ];

    assert.deepEqual(computeBalanceRatio(events), { [RIVERA]: 1, [OKAFOR]: 1 });
  });

  test('a bubble with no decision event never counts', () => {
    const events = [sessionCreated(), bubble(2, 'evt_B1', 'record_context', RIVERA)];
    assert.deepEqual(computeBalanceRatio(events), { [RIVERA]: 0, [OKAFOR]: 0 });
  });

  test('a later decision retracting a bubble (e.g. after a reassignment) drops it from the count', () => {
    const events = [
      sessionCreated(),
      bubble(2, 'evt_B1', 'record_context', RIVERA),
      decision(3, 'evt_B1', 'aired'),
      // A correcting decision appended later, folding the final outcome to
      // something other than aired — mirrors how record/views.ts folds an
      // aired-then-vetoed verdict down to vetoed.
      decision(4, 'evt_B1', 'vetoed'),
    ];
    assert.deepEqual(computeBalanceRatio(events), { [RIVERA]: 0, [OKAFOR]: 0 });
  });

  test('getBalanceRatio reads through an EventLogStore, matching getScoreboard/getRecap', () => {
    class FakeStore implements EventLogStore {
      #events: Envelope[];
      constructor(events: Envelope[]) {
        this.#events = events;
      }
      append(event: Envelope): void {
        this.#events.push(event);
      }
      getEvents(_sessionId: string, _query?: EventQuery): Envelope[] {
        return this.#events;
      }
      listSessions(_query?: SessionListQuery): SessionSummary[] {
        return [];
      }
      lastContiguousSeq(_sessionId: string): number {
        return this.#events.length;
      }
      close(): void {}
    }

    const store = new FakeStore([
      sessionCreated(),
      bubble(2, 'evt_B1', 'record_context', OKAFOR),
      decision(3, 'evt_B1', 'aired'),
    ]);

    assert.deepEqual(getBalanceRatio(store, 'ses_TEST'), { [RIVERA]: 0, [OKAFOR]: 1 });
  });
});

// ── balance-stress fixture (acceptance 6) ───────────────────────────────────

interface StressFixture {
  session_id: string;
  roster: Array<{ id: string; name: string; role: string; bound_diarization_id: number | null }>;
  candidates: Array<{ id: string; subject_roster_id: string; arrival_media_ts: number; topic: string }>;
  expected: {
    unconstrained_aired_by_subject: Record<string, number>;
    unconstrained_spread: number;

    window_only_aired_by_subject: Record<string, number>;
    window_only_suppressed_by_subject: Record<string, number>;
    window_only_suppressed_candidate_ids: string[];
    window_only_cumulative_spread: number;
    window_only_windowed_spread_at_each_aired_step_never_exceeds: number;
    window_only_final_windowed_ratio_at_media_ts_1320: Record<string, number>;

    window_plus_session_aired_by_subject: Record<string, number>;
    window_plus_session_suppressed_by_subject: Record<string, number>;
    window_plus_session_suppressed_candidate_ids: string[];
    window_plus_session_cumulative_spread: number;
    window_plus_session_windowed_spread_at_each_aired_step_never_exceeds: number;
    window_plus_session_final_windowed_ratio_at_media_ts_1320: Record<string, number>;
    window_plus_session_blocked_by_session_candidate_ids: string[];
  };
}

function loadFixture(): StressFixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, 'balance-stress.json'), 'utf8')) as StressFixture;
}

/**
 * Replays `fixture.candidates` (in arrival order) through a ledger and
 * returns the same shape of bookkeeping both the "window_only" and
 * "window_plus_session" fixture columns need: aired/suppressed counts,
 * suppressed candidate ids in order, and, per aired candidate, the windowed
 * spread immediately after it aired (acceptance 6's actual invariant).
 * `outcomes` additionally records the full `BalanceOutcome` for every
 * candidate, keyed by candidate id, so callers can assert WHICH bound
 * (window vs. session) blocked a given suppression.
 */
function replay(
  ledger: MediaTimeBalanceLedger,
  candidates: StressFixture['candidates'],
  rosterIds: string[],
) {
  const aired: Record<string, number> = Object.fromEntries(rosterIds.map((id) => [id, 0]));
  const suppressed: Record<string, number> = Object.fromEntries(rosterIds.map((id) => [id, 0]));
  const suppressedIds: string[] = [];
  const windowSpreads: number[] = [];
  const outcomes = new Map<string, ReturnType<MediaTimeBalanceLedger['check']>>();

  const sorted = [...candidates].sort((a, b) => a.arrival_media_ts - b.arrival_media_ts);
  for (const candidate of sorted) {
    const outcome = ledger.check(candidate.subject_roster_id, candidate.arrival_media_ts);
    outcomes.set(candidate.id, outcome);
    if (outcome.allowed) {
      ledger.noteAired(candidate.subject_roster_id, candidate.arrival_media_ts);
      aired[candidate.subject_roster_id] = (aired[candidate.subject_roster_id] ?? 0) + 1;
      windowSpreads.push(balanceSpread(ledger.windowedRatio(candidate.arrival_media_ts)));
    } else {
      suppressed[candidate.subject_roster_id] = (suppressed[candidate.subject_roster_id] ?? 0) + 1;
      suppressedIds.push(candidate.id);
    }
  }

  const lastTs = sorted[sorted.length - 1]!.arrival_media_ts;
  return {
    aired,
    suppressed,
    suppressedIds,
    windowSpreads,
    outcomes,
    cumulative: ledger.ratio(lastTs),
    finalWindowed: ledger.windowedRatio(lastTs),
    lastTs,
  };
}

describe('balance-stress fixture (acceptance 6)', () => {
  test('unconstrained run matches the skew documented in the fixture', () => {
    const fixture = loadFixture();
    const counts: Record<string, number> = {};
    for (const c of fixture.candidates) counts[c.subject_roster_id] = (counts[c.subject_roster_id] ?? 0) + 1;
    assert.deepEqual(counts, fixture.expected.unconstrained_aired_by_subject);
    assert.equal(balanceSpread(counts), fixture.expected.unconstrained_spread);
  });

  test('window_only run (session bound disabled) reproduces the pre-session-cap behavior and matches the fixture', () => {
    const fixture = loadFixture();
    const rosterIds = fixture.roster.map((r) => r.id);
    // sessionMaxDifference: Infinity disables the session bound entirely,
    // reproducing exactly what check() did before this revision — this is
    // the historical column the session cap was added to fix, kept
    // deliberately in the fixture rather than deleted.
    const ledger = new MediaTimeBalanceLedger(rosterIds, { sessionMaxDifference: Infinity });

    const result = replay(ledger, fixture.candidates, rosterIds);

    for (const spread of result.windowSpreads) {
      assert.ok(
        spread <= fixture.expected.window_only_windowed_spread_at_each_aired_step_never_exceeds,
        `windowed spread ${spread} exceeded the cap`,
      );
    }

    assert.deepEqual(result.aired, fixture.expected.window_only_aired_by_subject);
    assert.deepEqual(result.suppressed, fixture.expected.window_only_suppressed_by_subject);
    assert.deepEqual(result.suppressedIds, fixture.expected.window_only_suppressed_candidate_ids);
    assert.equal(balanceSpread(result.cumulative), fixture.expected.window_only_cumulative_spread);
    assert.deepEqual(result.finalWindowed, fixture.expected.window_only_final_windowed_ratio_at_media_ts_1320);

    // The evidence for why the session cap was added: the cumulative spread
    // exceeds BALANCE_MAX_DIFFERENCE even though no windowed step ever did.
    assert.ok(fixture.expected.window_only_cumulative_spread > BALANCE_MAX_DIFFERENCE);
  });

  test('window_plus_session run (current check()) closes the gap and matches the fixture', () => {
    const fixture = loadFixture();
    const rosterIds = fixture.roster.map((r) => r.id);
    const ledger = new MediaTimeBalanceLedger(rosterIds); // current defaults: both bounds active

    const result = replay(ledger, fixture.candidates, rosterIds);

    for (const spread of result.windowSpreads) {
      assert.ok(
        spread <= fixture.expected.window_plus_session_windowed_spread_at_each_aired_step_never_exceeds,
        `windowed spread ${spread} exceeded the cap`,
      );
    }

    assert.deepEqual(result.aired, fixture.expected.window_plus_session_aired_by_subject);
    assert.deepEqual(result.suppressed, fixture.expected.window_plus_session_suppressed_by_subject);
    assert.deepEqual(result.suppressedIds, fixture.expected.window_plus_session_suppressed_candidate_ids);
    assert.equal(balanceSpread(result.cumulative), fixture.expected.window_plus_session_cumulative_spread);
    assert.deepEqual(result.finalWindowed, fixture.expected.window_plus_session_final_windowed_ratio_at_media_ts_1320);

    // The whole-session cumulative spread must now respect the session cap —
    // this is the whole point of adding it.
    assert.ok(balanceSpread(result.cumulative) <= BALANCE_SESSION_MAX_DIFFERENCE);

    // The candidates blocked specifically BY THE SESSION BOUND (not the
    // window bound) must match the fixture's stated list, and each one's
    // recorded outcome reason must say so — this is the direct evidence that
    // adding the session cap changed a real decision the window alone would
    // not have made.
    for (const id of fixture.expected.window_plus_session_blocked_by_session_candidate_ids) {
      const outcome = result.outcomes.get(id);
      assert.ok(outcome, `expected an outcome recorded for ${id}`);
      assert.equal(outcome!.allowed, false);
      if (!outcome!.allowed) assert.equal(outcome!.reason, 'session_at_cap');
    }
  });

  test('the session cap measurably narrows the whole-session skew versus window_only', () => {
    const fixture = loadFixture();
    assert.ok(
      fixture.expected.window_plus_session_cumulative_spread < fixture.expected.window_only_cumulative_spread,
      'adding the session cap should narrow the cumulative spread versus the window-only baseline',
    );
    assert.ok(
      fixture.expected.window_only_cumulative_spread < fixture.expected.unconstrained_spread,
      'the window-only cumulative spread should already be smaller than the naive unconstrained spread',
    );
  });

  test('fact_R9 — the fixture\'s own late-event silence case — degrades to topic context, not silence (acceptance 7)', () => {
    // Concrete, fixture-grounded version of the "late-event silence" tests:
    // by the time fact_R9 arrives at media_ts 1320, Okafor has no further
    // candidates anywhere in this fixture (their last, fact_O2, arrived at
    // 600s), which is exactly the realistic shape of §5's "both participants
    // at the balance cap" edge case — record context about the capped
    // participant with nothing usable to say about anyone else.
    const fixture = loadFixture();
    const rosterIds = fixture.roster.map((r) => r.id);
    const ledger = new MediaTimeBalanceLedger(rosterIds);

    const beforeR9 = fixture.candidates
      .filter((c) => c.id !== 'fact_R9')
      .sort((a, b) => a.arrival_media_ts - b.arrival_media_ts);
    for (const candidate of beforeR9) {
      const outcome = ledger.check(candidate.subject_roster_id, candidate.arrival_media_ts);
      if (outcome.allowed) ledger.noteAired(candidate.subject_roster_id, candidate.arrival_media_ts);
    }

    const r9 = fixture.candidates.find((c) => c.id === 'fact_R9')!;
    const outcome = ledger.check(r9.subject_roster_id, r9.arrival_media_ts);
    assert.equal(outcome.allowed, false);
    if (!outcome.allowed) assert.equal(outcome.reason, 'session_at_cap');

    // No candidate about Okafor exists at this point in the fixture — the
    // selection layer would report an empty candidate list, not a ledger
    // state — so fallbackFor must degrade to topic_context, never nothing.
    assert.equal(fallbackFor(ledger, r9.subject_roster_id, [], r9.arrival_media_ts), 'topic_context');
  });
});
