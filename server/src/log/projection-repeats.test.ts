// ── Log projection: repeated claims, and attribution that follows the voice ────
//
// A `claim.unrated` with reason `duplicate` is the same assertion extracted again from an
// overlapping window. It is not an entry of its own: it is counted on the claim it repeats.
// And everything the log says about WHO follows the voice, exactly as the scoreboard does.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { RhetoricSpanFinding } from '../core/envelope.ts';
import { computeScoreboard } from '../record/views.ts';
import { computeLog } from './projection.ts';
import { Log, ROSTER, SESSION } from './test-events.ts';
import type { LogItem, LogProjection, LogUnratedItem, LogVerdictItem } from './types.ts';

function items(p: LogProjection): LogItem[] {
  return p.turns.flatMap((t) => t.utterances.flatMap((u) => u.items));
}

/** Two voices, one claim said and rated, then the same claim extracted again. */
function repeatedClaimLog(): Log {
  const L = new Log();
  L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
  L.utterance('u1', 10, 14, 1, 'spk_ALDER', 'Alder', 'The city cut the transit budget by twelve percent last year.');
  L.utterance('u2', 14, 18, 1, 'spk_ALDER', 'Alder', 'And we did not replace a single bus.');
  L.add('claim.unrated', 30, { claim: 'The city cut the transit budget by twelve percent', speaker_roster_id: 'spk_ALDER', source_utterance_ids: ['u1'], reason: 'duplicate' });
  // Events are stamped with the claim's own media time, so the verdict sits BEFORE the repeats
  // on the clock though it was emitted after the first of them (the panel takes seconds).
  L.verdict('v1', 20, 'The city cut the transit budget by twelve percent', 'FALSE', 'spk_ALDER', ['u1']);
  L.decision('v1', 41, 'aired');
  L.add('claim.unrated', 55, { claim: 'The city cut the transit budget by twelve percent last year', speaker_roster_id: 'spk_ALDER', source_utterance_ids: ['u1'], reason: 'duplicate' });
  return L;
}

describe('claim.unrated duplicates', () => {
  test('are not entries in either view', () => {
    const L = repeatedClaimLog();
    for (const audience of ['operator', 'public'] as const) {
      const p = computeLog(SESSION, L.events, { audience });
      assert.equal(items(p).filter((i) => i.kind === 'unrated').length, 0, `${audience}: no "not rated again" line`);
      assert.equal(p.counts.unrated, 0);
    }
  });

  test('count on the claim they repeat, with each time behind it', () => {
    const p = computeLog(SESSION, repeatedClaimLog().events);
    const v = items(p).find((i): i is LogVerdictItem => i.kind === 'verdict')!;
    assert.deepEqual(v.said_again, { count: 2, at: [30, 55] }, 'both repeats count, whichever side of the decision they fall on');
  });

  test('count on a claim that was not rated either', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
    L.utterance('u1', 10, 14, 1, 'spk_ALDER', 'Alder', 'The mayor met a donor in a secret meeting in March.');
    L.add('claim.unrated', 20, { claim: 'The mayor met a donor in a secret meeting in March', speaker_roster_id: 'spk_ALDER', source_utterance_ids: ['u1'], reason: 'no_evidence' }, 'unr_orig');
    L.add('claim.unrated', 25, { claim: 'The mayor met a donor in a secret meeting', speaker_roster_id: 'spk_ALDER', source_utterance_ids: ['u1'], reason: 'duplicate' });
    const p = computeLog(SESSION, L.events);
    const unr = items(p).filter((i): i is LogUnratedItem => i.kind === 'unrated');
    assert.equal(unr.length, 1, 'only the original is listed');
    assert.equal(unr[0]!.id, 'unr_orig');
    assert.deepEqual(unr[0]!.said_again, { count: 1, at: [25] });
  });

  test('other not-rated reasons are listed as before', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
    L.utterance('u1', 10, 14, 1, 'spk_ALDER', 'Alder', 'A claim about the harbour dredging contract.');
    for (const [i, reason] of (['no_evidence', 'no_convergence', 'lens_errors', 'unverifiable'] as const).entries()) {
      L.add('claim.unrated', 20 + i, { claim: `claim number ${i} about something different entirely ${reason}`, speaker_roster_id: 'spk_ALDER', source_utterance_ids: ['u1'], reason });
    }
    const p = computeLog(SESSION, L.events);
    assert.equal(items(p).filter((i) => i.kind === 'unrated').length, 4);
    assert.equal(p.counts.unrated, 4);
  });

  test('a repeat whose original is not in the log is dropped without trace', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
    L.utterance('u1', 10, 14, 1, 'spk_ALDER', 'Alder', 'Something said once.');
    L.add('claim.unrated', 20, { claim: 'Something entirely unrelated to anything recorded', speaker_roster_id: 'spk_ALDER', source_utterance_ids: ['u1'], reason: 'duplicate' });
    const p = computeLog(SESSION, L.events);
    assert.equal(items(p).length, 0);
  });

  test('a repeat is matched only to a claim inside the dedup window', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
    L.utterance('u1', 10, 14, 1, 'spk_ALDER', 'Alder', 'The city cut the transit budget by twelve percent.');
    L.verdict('v1', 10, 'The city cut the transit budget by twelve percent', 'FALSE', 'spk_ALDER', ['u1']);
    L.decision('v1', 11, 'aired');
    L.add('claim.unrated', 900, { claim: 'The city cut the transit budget by twelve percent', speaker_roster_id: 'spk_ALDER', source_utterance_ids: ['u1'], reason: 'duplicate' });
    const v = items(computeLog(SESSION, L.events)).find((i): i is LogVerdictItem => i.kind === 'verdict')!;
    assert.equal(v.said_again, undefined, 'far outside the 200 s window: not the same utterance of the claim');
  });

  test('do not change the per-speaker summary', () => {
    const L = repeatedClaimLog();
    const withRepeats = computeLog(SESSION, L.events).summary;
    const without = computeLog(SESSION, L.events.filter((e) => !(e.type === 'claim.unrated'))).summary;
    assert.deepEqual(withRepeats, without);
    assert.deepEqual(withRepeats, computeScoreboard(SESSION, L.events).tallies.map((t) => ({
      key: t.roster_id ?? `label:${t.label}`,
      roster_id: t.roster_id,
      label: t.label,
      off_roster: t.off_roster,
      role: t.roster_id !== null ? (ROSTER.find((r) => r.id === t.roster_id)?.role ?? null) : null,
      held_up: t.held_up,
      did_not_hold_up: t.did_not_hold_up,
      provisional: t.provisional,
      settled: t.held_up + t.did_not_hold_up,
      total: t.total,
      counts: t.counts,
    })));
  });
});

describe('attribution in the log follows the voice', () => {
  function swapLog(): Log {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
    // Voice 1 bound to Alder, voice 2 to Birch, as the binder first guessed.
    L.utterance('ref', 10, 14, 1, 'spk_ALDER', 'Alder', 'I would support limits above a threshold but not a ban.');
    L.utterance('quo', 20, 24, 2, 'spk_BIRCH', 'Birch', 'So you want to ban it outright.');
    const finding: RhetoricSpanFinding = {
      technique: 'straw_man',
      speaker_roster_id: 'spk_BIRCH',
      target_roster_id: 'spk_ALDER',
      source_utterance_ids: ['quo', 'ref'],
      summary: 'Characterised as a total ban; what was said was a limit.',
      quoted_span: { event_id: 'quo', text: 'ban it outright', media_ts: 20 },
      referent_span: { event_id: 'ref', text: 'limits above a threshold', media_ts: 10 },
      confidence: 0.9,
      confidence_label: 'HIGH',
      lens_votes: { detector: true, steelman: true, receipts: true },
    };
    L.add('rhetoric.finding', 25, finding, 'rh1');
    L.decision('rh1', 26, 'aired', 'rhetoric');
    return L;
  }

  test('a rhetoric finding names the target by the referent line\'s CURRENT voice binding', () => {
    const L = swapLog();
    // The operator finds the names were the wrong way round and swaps them (two events).
    L.add('speaker.reassigned', 40, { diarization_id: 1, from_roster_id: 'spk_ALDER', to_roster_id: 'spk_BIRCH' });
    L.add('speaker.reassigned', 40, { diarization_id: 2, from_roster_id: 'spk_BIRCH', to_roster_id: 'spk_ALDER' });
    const f = items(computeLog(SESSION, L.events)).find((i) => i.kind === 'rhetoric')!;
    assert.equal(f.kind === 'rhetoric' && f.speaker.roster_id, 'spk_ALDER', 'the quoted line is voice 2, now Alder');
    assert.equal(f.kind === 'rhetoric' && f.target?.roster_id, 'spk_BIRCH', 'and the referent is voice 1, now Birch: both swapped');
  });

  test('a finding whose voices were never reassigned keeps the attribution it was emitted with', () => {
    const f = items(computeLog(SESSION, swapLog().events)).find((i) => i.kind === 'rhetoric')!;
    assert.equal(f.kind === 'rhetoric' && f.speaker.roster_id, 'spk_BIRCH');
    assert.equal(f.kind === 'rhetoric' && f.target?.roster_id, 'spk_ALDER');
  });

  test('a claim drawn from two voices is credited by the scoreboard\'s rule, not by its first source', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
    L.utterance('a1', 10, 12, 1, 'spk_ALDER', 'Alder', 'You said taxes went up.');
    L.utterance('a2', 12, 14, 1, 'spk_ALDER', 'Alder', 'Taxes went up by nine percent.');
    L.utterance('b1', 14, 16, 2, 'spk_BIRCH', 'Birch', 'Taxes did not go up at all.');
    // Three sources: two from Alder, one from Birch. Alder holds more votes.
    L.verdict('v1', 30, 'Taxes went up by nine percent', 'FALSE', 'spk_ALDER', ['b1', 'a1', 'a2']);
    L.decision('v1', 31, 'aired');
    const p = computeLog(SESSION, L.events);
    const v = items(p).find((i): i is LogVerdictItem => i.kind === 'verdict')!;
    assert.equal(v.speaker.roster_id, 'spk_ALDER', 'the first source is Birch\'s line, but Alder holds the votes');
    // And it is the person the scoreboard counted it under.
    const tally = computeScoreboard(SESSION, L.events).tallies.find((t) => t.total === 1);
    assert.equal(tally?.roster_id, v.speaker.roster_id);
  });

  test('a tie between two voices names nobody, as the scoreboard does', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
    L.utterance('a1', 10, 12, 1, 'spk_ALDER', 'Alder', 'Taxes went up by nine percent.');
    L.utterance('b1', 14, 16, 2, 'spk_BIRCH', 'Birch', 'Taxes did not go up at all.');
    L.verdict('v1', 30, 'Taxes went up', 'FALSE', 'spk_ALDER', ['a1', 'b1']);
    L.decision('v1', 31, 'aired');
    const v = items(computeLog(SESSION, L.events)).find((i): i is LogVerdictItem => i.kind === 'verdict')!;
    assert.equal(v.speaker.roster_id, null);
    assert.equal(v.speaker.label, 'Unattributed');
  });
});
