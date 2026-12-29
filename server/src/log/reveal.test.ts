// ── Tests: delay-aware reveal ─────────────────────────────────────────────────
//
// The rule under test: a viewer on the delayed video must never be shown anything the
// video has not reached. Wall clock enters only as "how far into the media is the
// viewer", and every comparison is media time.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { computeLog } from './projection.ts';
import { delayedCutoff, filterRevealed, revealMediaTs, sessionStartWallMs, utteranceEnds } from './reveal.ts';
import { START_MS, SESSION, buildScenario } from './test-events.ts';
import type { LogItem, LogProjection } from './types.ts';

const { events } = buildScenario();
const ends = utteranceEnds(events);
const byId = (id: string) => events.find((e) => e.id === id)!;

function at(cutoff: number): LogProjection {
  return computeLog(SESSION, filterRevealed(events, cutoff), { audience: 'public', revealedTo: cutoff });
}
function items(p: LogProjection): LogItem[] {
  return p.turns.flatMap((t) => t.utterances.flatMap((u) => u.items));
}

describe('delayedCutoff', () => {
  test('is how far into the media the viewer is: time since start, minus the delay', () => {
    assert.equal(delayedCutoff(START_MS, START_MS + 145_000, 45), 100);
    assert.equal(delayedCutoff(START_MS, START_MS + 45_000, 45), 0);
    assert.equal(delayedCutoff(START_MS, START_MS + 10_000, 45), -35);
  });

  test('before the session has started, nothing can be revealed (never NaN)', () => {
    assert.equal(delayedCutoff(null, Date.now(), 45), Number.NEGATIVE_INFINITY);
    assert.equal(filterRevealed(events, Number.NEGATIVE_INFINITY).length, 0);
  });

  test('sessionStartWallMs reads session.started', () => {
    assert.equal(sessionStartWallMs(events), START_MS);
    assert.equal(sessionStartWallMs(events.filter((e) => e.type !== 'session.started')), null);
  });
});

describe('revealMediaTs', () => {
  test('an utterance is revealed when it has finished, not when it starts', () => {
    assert.equal(revealMediaTs(byId('u3'), ends), 22);
  });

  test('a verdict is never revealed before the words it rates', () => {
    const L = [byId('u3'), { ...byId('vrd_true'), media_ts: 15 }];
    const e = utteranceEnds(L);
    assert.equal(revealMediaTs(L[1]!, e), 22);
  });

  test('a decision that released a held item takes effect held_ms after its own stamp', () => {
    const held = events.find((e) => {
      const d = e.payload as { target_id?: string; outcome?: string };
      return e.type === 'decision' && d.target_id === 'vrd_held' && d.outcome === 'aired';
    })!;
    assert.equal(held.media_ts, 41.2);
    assert.equal(revealMediaTs(held, ends), 46.2);
  });

  test('a claim.unrated event waits for the utterance it cites', () => {
    const e = { ...byId('unr_1'), media_ts: 90 };
    assert.equal(revealMediaTs(e, ends), 99);
  });
});

describe('the public view as of a moment', () => {
  test('a viewer is never ahead of the video: every item and line is at or before the cutoff', () => {
    for (let cutoff = 0; cutoff <= 215; cutoff += 3.7) {
      const p = at(cutoff);
      for (const t of p.turns) {
        for (const u of t.utterances) {
          assert.ok(u.media_ts_end <= cutoff, `utterance ${u.id} ends ${u.media_ts_end} > ${cutoff}`);
          for (const i of u.items) {
            const when = i.kind === 'unrated' ? i.media_ts : i.aired_at;
            assert.ok(when <= cutoff, `${i.kind} ${i.id} at ${when} > ${cutoff}`);
            if (i.kind === 'verdict' && i.correction) assert.ok(i.correction.media_ts <= cutoff);
            if (i.kind !== 'unrated' && i.retraction) assert.ok(i.retraction.media_ts <= cutoff);
          }
        }
      }
      for (const c of p.corrections) assert.ok(c.media_ts <= cutoff);
    }
  });

  test('the rating appears only once its decision does, not when the verdict event is emitted', () => {
    // vrd_true is emitted at 30, aired at 30.2.
    assert.equal(items(at(30.1)).some((i) => i.id === 'vrd_true'), false);
    assert.equal(items(at(30.3)).some((i) => i.id === 'vrd_true'), true);
  });

  test('a held rating does not appear until the hold has run out', () => {
    assert.equal(items(at(45)).some((i) => i.id === 'vrd_held'), false);
    assert.equal(items(at(46.3)).some((i) => i.id === 'vrd_held'), true);
    const standing = items(at(46.3)).find((i) => i.id === 'vrd_held');
    assert.ok(standing && standing.kind === 'verdict');
    assert.equal(standing.status, 'standing', 'the veto at 49 is not revealed yet');
  });

  test('a veto shows up when the video reaches it, and not before', () => {
    const before = items(at(48.9)).find((i) => i.id === 'vrd_held');
    const after = items(at(49)).find((i) => i.id === 'vrd_held');
    assert.ok(before && before.kind === 'verdict' && after && after.kind === 'verdict');
    assert.equal(before.status, 'standing');
    assert.equal(after.status, 'retracted');
  });

  test('a correction is not shown before it was made, and the tally follows', () => {
    const early = at(139);
    const late = at(141);
    const v = items(early).find((i) => i.id === 'vrd_corr');
    assert.ok(v && v.kind === 'verdict');
    assert.equal(v.status, 'standing');
    assert.equal(v.verdict, 'FALSE');
    assert.equal(early.corrections.some((c) => c.kind === 'correction'), false);
    const lv = items(late).find((i) => i.id === 'vrd_corr');
    assert.ok(lv && lv.kind === 'verdict');
    assert.equal(lv.verdict, 'TRUE');
    // Birch has the reassigned teachers claim (TRUE) either way; the police claim is FALSE, then TRUE.
    assert.equal(early.summary.find((s) => s.label === 'Birch')!.held_up, 1);
    assert.equal(late.summary.find((s) => s.label === 'Birch')!.held_up, 2);
  });

  test('the speaker reassignment applies only from when it was made', () => {
    const before = at(124);
    const after = at(126);
    const labelOf = (p: LogProjection) => p.turns.find((t) => t.utterances.some((u) => u.id === 'u12'))!.speaker.label;
    assert.equal(labelOf(before), 'Unknown');
    assert.equal(labelOf(after), 'Birch');
  });

  test('the session is not "ended" for a viewer until the video reaches the end', () => {
    assert.equal(at(209).ended, false);
    assert.equal(at(210).ended, true);
  });

  test('summary counts are as of the cutoff: nothing in a tally that the transcript hides', () => {
    const p = at(31);
    assert.equal(p.summary.find((s) => s.label === 'Alder')!.total, 1);
    assert.equal(p.summary.find((s) => s.label === 'Birch')!.total, 0);
    assert.equal(p.counts.rated, 1);
  });

  test('at time zero only the opening line is not yet there; before it nothing is', () => {
    assert.equal(at(-1).turns.length, 0);
    assert.equal(at(5.4).turns.length, 0);
    assert.equal(at(5.5).turns.length, 1);
  });
});
