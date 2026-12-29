// ── Tests: log projection ─────────────────────────────────────────────────────
//
// The projection is the one place this component decides what a reader sees, so these
// tests pin the rules from CLAUDE.md and docs/event-vocabulary.md: a verdict event is
// not an aired verdict, a retraction stays visible, corrections follow the corrected
// value, and speaker.reassigned is replayed over the original attribution.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope } from '../core/envelope.ts';
import { computeScoreboard } from '../record/views.ts';
import { computeLog } from './projection.ts';
import { Log, SESSION, buildScenario } from './test-events.ts';
import type { LogItem, LogProjection, LogUnratedItem, LogVerdictItem } from './types.ts';

function allItems(p: LogProjection): LogItem[] {
  return p.turns.flatMap((t) => t.utterances.flatMap((u) => u.items));
}
function verdict(p: LogProjection, id: string): LogVerdictItem {
  const found = allItems(p).find((i): i is LogVerdictItem => i.kind === 'verdict' && i.id === id);
  assert.ok(found, `expected verdict item ${id}`);
  return found;
}
function unrated(p: LogProjection, id: string): LogUnratedItem {
  const found = allItems(p).find((i): i is LogUnratedItem => i.kind === 'unrated' && i.id === id);
  assert.ok(found, `expected unrated item ${id}`);
  return found;
}
function utteranceOf(p: LogProjection, itemId: string): string {
  for (const t of p.turns) for (const u of t.utterances) if (u.items.some((i) => i.id === itemId)) return u.id;
  assert.fail(`item ${itemId} is not attached to any utterance`);
}

const { events } = buildScenario();
const op = computeLog(SESSION, events, { audience: 'operator' });
const pub = computeLog(SESSION, events, { audience: 'public' });

describe('transcript', () => {
  test('every utterance appears once, in media order, with mm:ss-able media times', () => {
    const ids = op.turns.flatMap((t) => t.utterances.map((u) => u.id));
    assert.deepEqual(ids, ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u9', 'u10', 'u11', 'u12', 'u13', 'u14', 'u15']);
    assert.equal(op.counts.utterances, 15);
    const u3 = op.turns.flatMap((t) => t.utterances).find((u) => u.id === 'u3')!;
    assert.equal(u3.media_ts_start, 12);
    assert.equal(u3.media_ts_end, 22);
  });

  test('consecutive utterances by one speaker form one turn', () => {
    assert.deepEqual(op.turns[0]!.utterances.map((u) => u.id), ['u1', 'u2']);
    assert.equal(op.turns[0]!.speaker.label, 'Quill');
    assert.equal(op.turns[0]!.media_ts_start, 0);
    assert.equal(op.turns[0]!.media_ts_end, 10.5);
  });

  test('speaker.reassigned is replayed: the unbound voice joins Birch, and merges into his turn', () => {
    const u12Turn = op.turns.find((t) => t.utterances.some((u) => u.id === 'u12'))!;
    assert.equal(u12Turn.speaker.label, 'Birch');
    assert.equal(u12Turn.speaker.roster_id, 'spk_BIRCH');
    assert.deepEqual(u12Turn.utterances.map((u) => u.id), ['u12', 'u13']);
  });

  test('without the reassignment the same voice stays Unknown and off-roster', () => {
    const without = events.filter((e) => e.type !== 'speaker.reassigned');
    const p = computeLog(SESSION, without);
    const turn = p.turns.find((t) => t.utterances.some((u) => u.id === 'u12'))!;
    assert.equal(turn.speaker.label, 'Unknown');
    assert.equal(turn.speaker.off_roster, true);
    assert.equal(turn.speaker.key, 'label:Unknown');
  });

  test('a suppressed (garbled) utterance is kept, flagged unreliable, with its low-confidence spans', () => {
    const u13 = op.turns.flatMap((t) => t.utterances).find((u) => u.id === 'u13')!;
    assert.equal(u13.unreliable, true);
    assert.deepEqual(u13.low_confidence_spans, [{ start: 15, end: 22 }]);
  });

  test('the original utterance attribution in the log is not mutated by the replay', () => {
    const frozen = structuredClone(events);
    for (const e of frozen) Object.freeze(e);
    assert.doesNotThrow(() => computeLog(SESSION, frozen));
    const u12 = events.find((e) => e.id === 'u12') as Envelope<'utterance'>;
    assert.equal(u12.payload.speaker.roster_id, null);
  });
});

describe('what aired', () => {
  test('a normally aired verdict carries explanation, confidence label, panel outcome and sources with snippet and quote', () => {
    const v = verdict(op, 'vrd_true');
    assert.equal(v.status, 'standing');
    assert.equal(v.verdict, 'TRUE');
    assert.equal(v.provisional, false);
    assert.equal(v.confidence_label, 'HIGH');
    assert.equal(v.panel?.outcome, 'unanimous');
    assert.equal(v.sources.length, 2);
    assert.equal(v.sources[0]!.snippet, 'The structural deficit fell from $41.2 million to $24.7 million over the period.');
    assert.equal(v.sources[0]!.quote, 'a reduction of 40.0 percent');
    assert.equal(v.sources[1]!.snippet, null);
    assert.equal(v.speaker.label, 'Alder');
  });

  test('a verdict attaches to the utterance it cites, which is marked as part of a claim', () => {
    assert.equal(utteranceOf(op, 'vrd_true'), 'u3');
    const u3 = op.turns.flatMap((t) => t.utterances).find((u) => u.id === 'u3')!;
    assert.deepEqual(u3.claim_ids, ['vrd_true']);
  });

  test('a claim spanning two utterances: item on the first, both marked', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [{ id: 'spk_A', name: 'Ann', role: 'participant', bound_diarization_id: null }] });
    L.utterance('a', 0, 4, 0, 'spk_A', 'Ann', 'The bridge cost');
    L.utterance('b', 4, 8, 0, 'spk_A', 'Ann', 'two hundred million dollars.');
    L.verdict('v', 12, 'The bridge cost $200 million.', 'TRUE', 'spk_A', ['a', 'b']);
    L.decision('v', 12.1, 'aired');
    const p = computeLog(SESSION, L.events);
    assert.equal(utteranceOf(p, 'v'), 'a');
    assert.deepEqual(p.turns[0]!.utterances.map((u) => u.claim_ids), [['v'], ['v']]);
  });

  test('aired_marked is provisional and says so', () => {
    const v = verdict(op, 'vrd_prov');
    assert.equal(v.provisional, true);
    assert.equal(v.verdict, 'MISLEADING');
    assert.equal(v.panel?.outcome, 'split');
    assert.equal(v.confidence_label, 'MEDIUM');
  });

  test('a verdict with no decision, or only a suppression, is never shown as a rating', () => {
    const ids = allItems(op).filter((i) => i.kind === 'verdict').map((i) => i.id);
    for (const never of ['vrd_unv', 'vrd_low']) assert.ok(!ids.includes(never), never);

    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [] });
    L.utterance('a', 0, 4, 0, null, 'Unknown', 'A claim');
    L.verdict('v', 6, 'A claim', 'FALSE', null, ['a']);
    const p = computeLog(SESSION, L.events);
    assert.equal(allItems(p).length, 0, 'no decision yet: nothing shown, not even as unrated');
  });

  test('UNVERIFIABLE never appears as a rating; it is "checked, not rated" with a reason', () => {
    const u = unrated(op, 'vrd_unv');
    assert.equal(u.reason_code, 'unverifiable');
    assert.match(u.reason, /not enough/);
    for (const i of allItems(op)) if (i.kind === 'verdict') assert.notEqual(i.verdict, 'UNVERIFIABLE' as never);
  });

  test('a suppressed verdict is "checked, not rated: low confidence" and its verdict is not leaked', () => {
    const u = unrated(op, 'vrd_low');
    assert.equal(u.reason_code, 'low_confidence');
    assert.ok(!JSON.stringify(u).includes('FALSE'));
  });

  test('an UNVERIFIABLE that was somehow aired is still not a rating', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [] });
    L.utterance('a', 0, 4, 0, null, 'Unknown', 'Something');
    L.verdict('v', 6, 'Something', 'UNVERIFIABLE', null, ['a']);
    L.decision('v', 6.1, 'aired');
    const p = computeLog(SESSION, L.events);
    assert.equal(unrated(p, 'v').reason_code, 'unverifiable');
    assert.equal(p.counts.rated, 0);
  });
});

describe('retractions and corrections', () => {
  test('a verdict vetoed after it aired is kept, struck through, with how long it was up', () => {
    const v = verdict(op, 'vrd_held');
    assert.equal(v.status, 'retracted');
    assert.equal(v.retraction?.how, 'veto');
    assert.equal(v.retraction?.aired, true);
    assert.equal(v.retraction?.aired_duration_s, 2.8);
    assert.equal(v.retraction?.media_ts, 49);
    assert.equal(v.verdict, 'FALSE', 'what had aired is still readable');
    assert.equal(v.aired_at, 41.2 + 5, 'the pre-air hold is added to the decision stamp');
  });

  test('veto reason and note are operator-only', () => {
    assert.equal(verdict(op, 'vrd_held').retraction?.reason_code, 'evidence_weak');
    assert.equal(verdict(op, 'vrd_held').retraction?.note, 'only one source');
    const r = verdict(pub, 'vrd_held').retraction!;
    assert.equal(r.reason_code, null);
    assert.equal(r.note, null);
  });

  test('vetoed inside the hold: operator sees a retraction that never aired; the public sees only "not rated"', () => {
    const v = verdict(op, 'vrd_pre');
    assert.equal(v.status, 'retracted');
    assert.equal(v.retraction?.aired, false);
    assert.equal(v.retraction?.reason_code, 'legal_risk');

    const none = allItems(pub).find((i) => i.kind === 'verdict' && i.id === 'vrd_pre');
    assert.equal(none, undefined, 'the public log has no rating item for it');
    const u = unrated(pub, 'vrd_pre');
    assert.equal(u.reason_code, 'other');
    assert.match(u.reason, /withdrawn before it was published/);
    assert.ok(!JSON.stringify(pub).includes('legal_risk'));
    assert.ok(!JSON.stringify(pub).includes('Council minutes show three votes'), 'the withheld explanation is not in the public data');
  });

  test('cleared by a kill switch after airing: retracted, how = kill', () => {
    const v = verdict(op, 'vrd_kill');
    assert.equal(v.status, 'retracted');
    assert.equal(v.retraction?.how, 'kill');
    assert.equal(v.retraction?.aired, true);
  });

  test('verdict.corrected: the corrected value stands, the original and the author are visible', () => {
    const v = verdict(op, 'vrd_corr');
    assert.equal(v.status, 'corrected');
    assert.equal(v.verdict, 'TRUE');
    assert.equal(v.original_verdict, 'FALSE');
    assert.equal(v.correction?.corrected_by, 'system');
    assert.equal(v.correction?.sources.length, 1);
    assert.match(v.correction!.explanation, /priority-call average/);
    assert.match(v.explanation!, /median of 6.1/, 'the original explanation is still there');
  });

  test('a correction to UNVERIFIABLE is shown as retracted, not as a rating', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [] });
    L.utterance('a', 0, 4, 0, null, 'Unknown', 'A claim');
    L.verdict('v', 6, 'A claim', 'FALSE', null, ['a']);
    L.decision('v', 6.1, 'aired');
    L.add('verdict.corrected', 20, {
      target_id: 'v', from_verdict: 'FALSE', to_verdict: 'UNVERIFIABLE', explanation: 'Source withdrawn.',
      sources: [], corrected_by: 'producer', operator_id: 'op1', corrected_at_media_ts: 20, original_media_ts: 6,
    });
    const p = computeLog(SESSION, L.events);
    const v = verdict(p, 'v');
    assert.equal(v.status, 'retracted');
    assert.equal(v.verdict, null);
    assert.equal(v.retraction?.how, 'correction');
    assert.equal(v.original_verdict, 'FALSE');
  });

  test('the corrections list has the correction and each retraction that aired, in media order', () => {
    const rows = op.corrections.map((c) => `${c.kind}:${c.target_id}`);
    assert.deepEqual(rows, ['retraction:vrd_held', 'retraction:vrd_pre', 'correction:vrd_corr', 'retraction:vrd_kill']);
    const corr = op.corrections.find((c) => c.kind === 'correction')!;
    assert.equal(corr.by, 'system');
    assert.equal(corr.from_verdict, 'FALSE');
    assert.equal(corr.to_verdict, 'TRUE');
  });

  test('the public corrections list omits the retraction nobody saw', () => {
    assert.ok(!pub.corrections.some((c) => c.target_id === 'vrd_pre'));
    assert.ok(pub.corrections.some((c) => c.target_id === 'vrd_held'));
  });
});

describe('rhetoric, context, unrated events', () => {
  test('a span finding carries both spans and attaches to the utterance that was quoted', () => {
    const item = allItems(op).find((i) => i.kind === 'rhetoric' && i.id === 'rhe_straw');
    assert.ok(item && item.kind === 'rhetoric');
    assert.equal(item.technique, 'straw_man');
    assert.equal(item.quoted_span?.text, 'my opponent thinks the city should just stop building anything at all');
    assert.equal(item.referent_span?.event_id, 'u8');
    assert.equal(item.target?.label, 'Birch');
    assert.equal(utteranceOf(op, 'rhe_straw'), 'u14');
    assert.equal(item.provisional, false);
  });

  test('a gish gallop (no spans) attaches by time and aired_marked is provisional', () => {
    const item = allItems(op).find((i) => i.kind === 'rhetoric' && i.id === 'rhe_gish');
    assert.ok(item && item.kind === 'rhetoric');
    assert.equal(item.quoted_span, null);
    assert.equal(item.provisional, true);
    assert.match(item.summary, /7\.5 claims a minute, 60% unsupported/);
    assert.equal(utteranceOf(op, 'rhe_gish'), 'u15', "Birch's latest line at that moment");
  });

  test('context bubbles appear when they aired', () => {
    const item = allItems(op).find((i) => i.kind === 'context');
    assert.ok(item && item.kind === 'context');
    assert.equal(item.headline, 'Riverbend budgets on a fiscal year from July');
    assert.equal(item.source.publisher, 'records.example.org');
  });

  test('suppressed rhetoric and context are not shown at all', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [] });
    L.utterance('a', 0, 4, 0, null, 'Unknown', 'Words');
    L.add('context.bubble', 5, { kind: 'topic_context', subject_roster_id: null, topic: 't', headline: 'h', detail: 'd', source: { url: 'https://x.test', publisher: 'x.test' }, confidence: 0.1, relevance: 0.1 }, 'ctx');
    L.decision('ctx', 5.1, 'suppressed', 'context');
    L.decision('ctx2', 5.1, 'killed', 'context');
    const p = computeLog(SESSION, L.events);
    assert.equal(allItems(p).length, 0);
  });

  test('claim.unrated, when the log has it, appears with its reason; when it does not, nothing breaks', () => {
    const u = unrated(op, 'unr_1');
    assert.equal(u.claim, 'My opponent will raise your taxes the minute he is in.');
    assert.match(u.reason, /prediction/i);
    assert.equal(utteranceOf(op, 'unr_1'), 'u10');
    assert.equal(u.speaker?.label, 'Alder');

    const without = computeLog(SESSION, events.filter((e) => (e.type as string) !== 'claim.unrated'));
    assert.equal(allItems(without).some((i) => i.id === 'unr_1'), false);
    assert.equal(without.counts.unrated, op.counts.unrated - 1);
  });

  test('a claim.unrated with a payload we do not understand is skipped, not rendered empty', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [] });
    L.utterance('a', 0, 4, 0, null, 'Unknown', 'Words');
    L.add('claim.unrated' as never, 5, { something: 'else' } as never);
    assert.equal(allItems(computeLog(SESSION, L.events)).length, 0);
  });
});

describe('summary comes from the scoreboard, and agrees with the cards', () => {
  test('held_up / total per speaker are the scoreboard tallies', () => {
    const board = computeScoreboard(SESSION, events);
    for (const tally of board.tallies) {
      const s = op.summary.find((x) => x.label === tally.label)!;
      assert.equal(s.total, tally.total, tally.label);
      assert.equal(s.held_up, tally.held_up, tally.label);
      assert.equal(s.settled, tally.held_up + tally.did_not_hold_up, tally.label);
      assert.equal(s.provisional, tally.provisional, tally.label);
    }
  });

  test('the cards on the page add up to the same numbers (standing or corrected, by speaker)', () => {
    const byKey = new Map<string, { held: number; total: number }>();
    for (const i of allItems(op)) {
      if (i.kind !== 'verdict' || i.status === 'retracted' || i.verdict === null) continue;
      const row = byKey.get(i.speaker.key) ?? { held: 0, total: 0 };
      row.total++;
      if (i.verdict === 'TRUE' || i.verdict === 'SUBSTANTIALLY TRUE') row.held++;
      byKey.set(i.speaker.key, row);
    }
    for (const s of op.summary) {
      const row = byKey.get(s.key) ?? { held: 0, total: 0 };
      assert.deepEqual({ held: s.held_up, total: s.total }, row, s.label);
    }
  });

  test('the reassigned claim counts for Birch; retracted and unrated count for no one', () => {
    const birch = op.summary.find((s) => s.label === 'Birch')!;
    const alder = op.summary.find((s) => s.label === 'Alder')!;
    // Birch: corrected-to-TRUE police claim + reassigned teachers claim. (held veto, pre-veto, low-conf excluded)
    assert.equal(birch.total, 2);
    assert.equal(birch.held_up, 2);
    // Alder: TRUE deficit + MISLEADING homes. (unverifiable, killed excluded)
    assert.equal(alder.total, 2);
    assert.equal(alder.held_up, 1);
  });
});

describe('metadata', () => {
  test('session facts, roster and the blocklist version in force', () => {
    assert.equal(op.title, 'Riverbend mayoral debate');
    assert.equal(op.started_at, '2026-10-01T19:00:00.000Z');
    assert.equal(op.ended, true);
    assert.equal(op.duration_s, 210);
    assert.equal(op.blocklist_version, '1.0.0');
    assert.deepEqual(op.roster.map((r) => r.name), ['Quill', 'Alder', 'Birch']);
    assert.equal(op.through_seq, events[events.length - 1]!.seq);
  });

  test('the source policy in force, without its domain lists; null when the session did not record one', () => {
    assert.equal(op.source_policy, null);
    const L = new Log();
    L.add('session.created', 0, {
      title: 't', source_type: 'file', language: 'en', roster: [], blocklist_version: '1',
      source_policy: { mode: 'allowlist', allowlist_version: '0.1.0', allowlist_status: 'DRAFT', allowed_domains: ['local.example'] },
    });
    assert.deepEqual(computeLog(SESSION, L.events, { audience: 'public' }).source_policy, {
      mode: 'allowlist', allowlist_version: '0.1.0', allowlist_status: 'DRAFT',
    });
    const B = new Log();
    B.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [], source_policy: { mode: 'blocklist' } });
    assert.deepEqual(computeLog(SESSION, B.events).source_policy, { mode: 'blocklist', allowlist_version: null, allowlist_status: null });
  });

  test('an empty log is a valid, empty projection', () => {
    const p = computeLog(SESSION, []);
    assert.deepEqual(p.turns, []);
    assert.equal(p.through_seq, 0);
    assert.equal(p.counts.utterances, 0);
  });

  test('public view drops numeric confidence', () => {
    assert.equal(verdict(op, 'vrd_true').confidence, 0.92);
    assert.equal(verdict(pub, 'vrd_true').confidence, null);
    assert.equal(verdict(pub, 'vrd_true').confidence_label, 'HIGH');
  });

  test('event order in the input does not matter: the projection sorts by seq', () => {
    const shuffled = [...events].reverse();
    assert.deepEqual(computeLog(SESSION, shuffled), op);
  });
});

describe('card number, claim label and prior check', () => {
  test('card numbers follow the order verdicts first aired; a verdict that never aired has none', () => {
    const numbers = allItems(op)
      .filter((i): i is LogVerdictItem => i.kind === 'verdict')
      .map((i) => [i.id, i.card_number] as const);
    const aired = numbers.filter(([, n]) => n !== null);
    // 1..n with no gaps, in the order their first aired decision appears.
    assert.deepEqual(aired.map(([, n]) => n).sort((a, b) => a! - b!), aired.map((_, i) => i + 1));
    const decisions = events.filter((e): e is Envelope<'decision'> => e.type === 'decision');
    const firstAired = decisions
      .filter((e) => e.payload.track === 'verdict')
      .filter((e) => e.payload.outcome === 'aired' || e.payload.outcome === 'aired_marked')
      .map((e) => e.payload.target_id)
      .filter((id, i, all) => all.indexOf(id) === i);
    for (const [id, n] of aired) assert.equal(n, firstAired.indexOf(id) + 1, id);
    // Vetoed after air: still numbered. Vetoed inside the hold (never aired): not.
    assert.equal(verdict(op, 'vrd_held').card_number, firstAired.indexOf('vrd_held') + 1);
    assert.equal(verdict(op, 'vrd_true').card_number, 1);
  });

  test('the public view carries the same numbers as the operator view', () => {
    for (const item of allItems(pub)) {
      if (item.kind !== 'verdict') continue;
      assert.equal(item.card_number, verdict(op, item.id).card_number, item.id);
    }
  });

  test('claim_label is the recorded one, else the claim cut at a word boundary', () => {
    // The scenario's events predate the field, so this is the fallback.
    assert.equal(verdict(op, 'vrd_true').claim_label, 'The city cut its deficit by forty percent…');

    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [] });
    L.utterance('u1', 0, 5, 0, null, 'Unknown', 'Something was said.');
    L.verdict('v1', 5, 'Tuition doubled since 2015.', 'TRUE', null, ['u1'], { claim_label: 'Tuition since 2015' });
    L.decision('v1', 5.1, 'aired');
    const p = computeLog(SESSION, L.events);
    assert.equal(verdict(p, 'v1').claim_label, 'Tuition since 2015');
  });

  test('prior_check is carried to the item, stale flag included; absent means null', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [] });
    L.utterance('u1', 0, 5, 0, null, 'Unknown', 'Something was said.');
    L.verdict('v1', 5, 'A claim that was fact-checked before.', 'FALSE', null, ['u1'], {
      prior_check: { publisher: 'Example Fact Desk', rating: 'Mostly False', url: 'https://factdesk.example/x', review_date: '2023-11-02T00:00:00Z', stale: true },
    });
    L.decision('v1', 5.1, 'aired');
    L.verdict('v2', 6, 'A claim nobody checked before.', 'TRUE', null, ['u1']);
    L.decision('v2', 6.1, 'aired');
    for (const audience of ['operator', 'public'] as const) {
      const p = computeLog(SESSION, L.events, { audience });
      assert.deepEqual(verdict(p, 'v1').prior_check, {
        publisher: 'Example Fact Desk',
        rating: 'Mostly False',
        url: 'https://factdesk.example/x',
        review_date: '2023-11-02T00:00:00Z',
        stale: true,
      });
      assert.equal(verdict(p, 'v2').prior_check, null);
    }
  });
});

describe('withdrawn before air: cleared by policy, never reached the audience', () => {
  // A verdict that cleared policy at 30 s and was pulled at 40 s while the delayed video had
  // not yet reached the claim. The `aired` decision is a statement about policy only.
  function pulledWhileQueued(audience: 'operator' | 'public'): LogProjection {
    const L = new Log();
    L.add('session.created', 0, {
      title: 'queued pull',
      source_type: 'file',
      language: 'en',
      roster: [{ id: 'spk_A', name: 'Alder', role: 'participant', bound_diarization_id: null }],
      blocklist_version: '1.0.0',
    });
    L.utterance('u1', 0, 10, 1, 'spk_A', 'Alder', 'The deficit fell by forty percent.');
    L.verdict('vrd_q', 12, 'The deficit fell by forty percent.', 'FALSE', 'spk_A', ['u1']);
    L.decision('vrd_q', 30, 'aired');
    L.add('producer.vetoed', 40, { target_id: 'vrd_q', reason_code: null, note: null, aired_duration_s: 0, vetoed_at_media_ts: 40 });
    L.decision('vrd_q', 40, 'vetoed', 'verdict', undefined, { seen_by_audience: false });
    return computeLog(SESSION, L.events, { audience });
  }

  test('the operator sees a retraction that never aired, with zero seconds on screen', () => {
    const v = verdict(pulledWhileQueued('operator'), 'vrd_q');
    assert.equal(v.status, 'retracted');
    assert.equal(v.retraction?.how, 'veto');
    assert.equal(v.retraction?.aired, false);
    assert.equal(v.retraction?.aired_duration_s, 0);
  });

  test('the public log has no correction notice for something nobody saw, only "not rated"', () => {
    const p = pulledWhileQueued('public');
    assert.equal(allItems(p).find((i) => i.kind === 'verdict'), undefined);
    assert.match(unrated(p, 'vrd_q').reason, /withdrawn before it was published/);
    assert.deepEqual(p.corrections.filter((c) => c.kind === 'retraction'), []);
  });

  test('without the flag the same events read as aired then retracted (an item the audience saw)', () => {
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: [], blocklist_version: '1' });
    L.utterance('u1', 0, 10, 1, null, 'Unknown', 'x');
    L.verdict('vrd_s', 12, 'x', 'FALSE', null, ['u1']);
    L.decision('vrd_s', 30, 'aired');
    L.add('producer.vetoed', 40, { target_id: 'vrd_s', reason_code: null, note: null, aired_duration_s: 4, vetoed_at_media_ts: 40 });
    L.decision('vrd_s', 40, 'vetoed');
    assert.equal(verdict(computeLog(SESSION, L.events, { audience: 'operator' }), 'vrd_s').retraction?.aired, true);
  });
});
