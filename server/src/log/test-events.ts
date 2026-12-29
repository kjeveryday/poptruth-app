// ── Public log — event builders for tests and the demo fixture ────────────────
//
// A small, fully fictional debate (Riverbend mayoral, Alder vs Birch, moderated by
// Quill) assembled event by event, so every projection rule has something real to
// bite on. Not a test file itself (no `.test.ts` suffix) — it is imported by the
// log's tests, and `scripts/make-log-fixture.ts` writes it to fixtures/log/.
//
// Nothing here is real: names, claims, sources and figures are invented.

import type { Envelope, EventType, PayloadFor } from '../core/envelope.ts';

export const SESSION = 'ses_LOGDEMO';
export const START_WALL = '2026-10-01T19:00:00.000Z';
export const START_MS = Date.parse(START_WALL);

export const ROSTER = [
  { id: 'spk_QUILL', name: 'Quill', role: 'moderator' as const, bound_diarization_id: null },
  { id: 'spk_ALDER', name: 'Alder', full_name: 'Mara Alder', role: 'participant' as const, bound_diarization_id: null },
  { id: 'spk_BIRCH', name: 'Birch', full_name: 'Theo Birch', role: 'participant' as const, bound_diarization_id: null },
];

export class Log {
  readonly events: Envelope[] = [];
  #seq = 0;

  /** Continue after events built elsewhere: the next event gets the next seq. */
  resume(events: readonly Envelope[]): void {
    for (const e of events) this.events.push(e);
    this.#seq = events.reduce((m, e) => Math.max(m, e.seq), 0);
  }

  add<T extends EventType>(type: T, mediaTs: number, payload: PayloadFor<T>, id?: string): Envelope<T> {
    this.#seq += 1;
    const e = {
      v: 1,
      id: id ?? `evt_${String(this.#seq).padStart(4, '0')}`,
      session_id: SESSION,
      type,
      seq: this.#seq,
      emitted_at: new Date(START_MS + mediaTs * 1000).toISOString(),
      media_ts: mediaTs,
      payload,
    } as Envelope<T>;
    this.events.push(e);
    return e;
  }

  utterance(
    id: string,
    start: number,
    end: number,
    diarizationId: number,
    rosterId: string | null,
    label: string,
    text: string,
    extra: { suppressed?: boolean; spans?: { start: number; end: number; confidence: number }[] } = {},
  ): Envelope<'utterance'> {
    return this.add(
      'utterance',
      start,
      {
        text,
        speaker: { diarization_id: diarizationId, roster_id: rosterId, label, binding: rosterId ? 'auto' : 'unbound' },
        media_ts_start: start,
        media_ts_end: end,
        asr_confidence: extra.suppressed ? 0.5 : 0.95,
        low_confidence_spans: extra.spans ?? [],
        suppressed: extra.suppressed ?? false,
      },
      id,
    );
  }

  verdict(
    id: string,
    at: number,
    claim: string,
    verdict: PayloadFor<'verdict'>['verdict'],
    speaker: string | null,
    utteranceIds: string[],
    opts: Partial<PayloadFor<'verdict'>> = {},
  ): Envelope<'verdict'> {
    return this.add(
      'verdict',
      at,
      {
        claim,
        verdict,
        explanation: `Checked against the published record: ${claim}`,
        speaker_roster_id: speaker,
        source_utterance_ids: utteranceIds,
        sources: [
          { url: 'https://records.example.org/budget-2026', title: 'Riverbend budget office, annual report', publisher: 'records.example.org', published: '2026-06-30' },
        ],
        panel: { outcome: 'unanimous', lens_verdicts: { refute: verdict, sourcing: verdict, framing: verdict } },
        confidence: 0.92,
        confidence_label: 'HIGH',
        ...opts,
      },
      id,
    );
  }

  decision(
    targetId: string,
    at: number,
    outcome: PayloadFor<'decision'>['outcome'],
    track: PayloadFor<'decision'>['track'] = 'verdict',
    heldMs?: number,
    extra: Partial<PayloadFor<'decision'>> = {},
  ): Envelope<'decision'> {
    return this.add('decision', at, {
      target_id: targetId,
      track,
      outcome,
      confidence: 0.9,
      thresholds: { air: 0.75, suppress: 0.45 },
      auto: outcome !== 'vetoed' && outcome !== 'killed',
      decided_at_media_ts: at,
      ...(heldMs !== undefined ? { held_ms: heldMs } : {}),
      ...extra,
    });
  }
}

export interface Scenario {
  events: Envelope[];
  /** Ids of the interesting events, by what they are. */
  ids: Record<string, string>;
}

/**
 * The demo debate. ~210 seconds of media.
 *
 * Claims, by the key in `ids`:
 *   c_true        Alder, TRUE, aired normally, source with snippet and quote
 *   c_held_veto   Birch, FALSE, held 5s, aired, vetoed 3s later          -> retracted (aired)
 *   c_provisional Alder, MISLEADING, aired_marked                         -> provisional
 *   c_corrected   Birch, FALSE, aired, then corrected to TRUE by system   -> corrected
 *   c_unverifiable Alder, UNVERIFIABLE, suppressed                        -> checked, not rated
 *   c_lowconf     Birch, FALSE, suppressed (confidence below threshold)   -> checked, not rated
 *   c_prevetoed   Birch, FALSE, held then vetoed inside the hold          -> never aired
 *   c_killed      Alder, TRUE, aired then cleared by a kill switch        -> retracted (kill)
 *   c_reassigned  voice 3 ("Unknown"), TRUE, later reassigned to Birch
 */
export function buildScenario(): Scenario {
  const L = new Log();
  const ids: Record<string, string> = {};

  L.add('session.created', 0, {
    title: 'Riverbend mayoral debate',
    source_type: 'file',
    language: 'en',
    roster: ROSTER,
    blocklist_version: '1.0.0',
  });
  L.add('session.started', 0, { started_at: START_WALL, source_type: 'file' });

  // ── Transcript ──────────────────────────────────────────────────────────────
  L.utterance('u1', 0, 5.5, 0, 'spk_QUILL', 'Quill', 'Good evening, and welcome to the Riverbend mayoral debate.');
  L.add('speaker.bound', 0, { diarization_id: 0, roster_id: 'spk_QUILL', method: 'auto' });
  L.utterance('u2', 6, 10.5, 0, 'spk_QUILL', 'Quill', 'First question: the state of the city budget.');
  L.utterance('u3', 12, 22, 1, 'spk_ALDER', 'Alder', 'Since I took office the city has cut its deficit by forty percent.');
  L.utterance('u4', 23, 33, 2, 'spk_BIRCH', 'Birch', 'That is not what the books say. We also have the highest tax rate in the state.');
  L.utterance('u5', 34, 44, 1, 'spk_ALDER', 'Alder', 'We built five hundred new homes last year, more than any city our size.');
  L.utterance('u6', 45, 55, 2, 'spk_BIRCH', 'Birch', 'Our police respond to every call in under five minutes.');
  L.utterance('u7', 56, 66, 1, 'spk_ALDER', 'Alder', 'Unemployment here is at a record low and my opponent wants to hide it.');
  L.utterance('u8', 67, 77, 2, 'spk_BIRCH', 'Birch', 'The library budget has doubled under this council.');
  L.utterance('u9', 78, 88, 2, 'spk_BIRCH', 'Birch', 'Alder has never once voted to fund the fire department.');
  L.utterance('u10', 89, 99, 1, 'spk_ALDER', 'Alder', 'My opponent will raise your taxes the minute he is in.');
  L.utterance('u11', 100, 110, 1, 'spk_ALDER', 'Alder', 'The harbour dredging project came in on budget.');
  L.utterance('u12', 111, 121, 3, null, 'Unknown', 'Our schools gained two hundred teachers since the last election.');
  L.utterance('u13', 122, 132, 2, 'spk_BIRCH', 'Birch', 'We spent forty garbled million on roads.', {
    suppressed: true,
    spans: [{ start: 15, end: 22, confidence: 0.3 }],
  });
  L.utterance('u14', 133, 143, 1, 'spk_ALDER', 'Alder', 'So my opponent thinks the city should just stop building anything at all.');
  L.utterance('u15', 144, 154, 2, 'spk_BIRCH', 'Birch', 'Our library hours, our parks, our buses: nobody else has a plan for any of it.');

  // ── Verdicts and their decisions ────────────────────────────────────────────
  ids['c_true'] = 'vrd_true';
  L.verdict('vrd_true', 30, 'The city cut its deficit by forty percent since Alder took office.', 'TRUE', 'spk_ALDER', ['u3'], {
    sources: [
      {
        url: 'https://records.example.org/budget-2026',
        title: 'Riverbend budget office, annual report',
        publisher: 'records.example.org',
        published: '2026-06-30',
        snippet: 'The structural deficit fell from $41.2 million to $24.7 million over the period.',
        quote: 'a reduction of 40.0 percent',
      } as never,
      { url: 'https://news.example.com/riverbend-deficit', title: 'Riverbend deficit narrows', publisher: 'news.example.com', published: '2026-07-02' },
    ],
  });
  L.decision('vrd_true', 30.2, 'aired');

  ids['c_held_veto'] = 'vrd_held';
  L.verdict('vrd_held', 41, 'Riverbend has the highest tax rate in the state.', 'FALSE', 'spk_BIRCH', ['u4'], {
    explanation: 'Three other counties levy a higher rate.',
  });
  L.decision('vrd_held', 41.2, 'aired', 'verdict', 5000);
  L.add('producer.vetoed', 49, { target_id: 'vrd_held', reason_code: 'evidence_weak', note: 'only one source', aired_duration_s: 2.8, vetoed_at_media_ts: 49 });
  L.decision('vrd_held', 49, 'vetoed');

  ids['c_provisional'] = 'vrd_prov';
  L.verdict('vrd_prov', 52, 'Riverbend built five hundred new homes last year, more than any city its size.', 'MISLEADING', 'spk_ALDER', ['u5'], {
    explanation: 'The count includes units permitted but not built.',
    panel: { outcome: 'split', lens_verdicts: { refute: 'MISLEADING', sourcing: 'SUBSTANTIALLY TRUE', framing: 'MISLEADING' } },
    confidence: 0.6,
    confidence_label: 'MEDIUM',
  });
  L.decision('vrd_prov', 52.2, 'aired_marked');

  ids['c_corrected'] = 'vrd_corr';
  L.verdict('vrd_corr', 63, 'Police respond to every call in under five minutes.', 'FALSE', 'spk_BIRCH', ['u6'], {
    explanation: 'The department reports a median of 6.1 minutes.',
  });
  L.decision('vrd_corr', 63.2, 'aired', 'verdict', 5000);
  L.add('verdict.corrected', 140, {
    target_id: 'vrd_corr',
    from_verdict: 'FALSE',
    to_verdict: 'TRUE',
    explanation: 'The first check used the median; the claim, read as the priority-call average, matches the department figure of 4.8 minutes.',
    sources: [{ url: 'https://police.example.gov/response-times', title: 'Response time dashboard', publisher: 'police.example.gov', published: '2026-09-01' }],
    corrected_by: 'system',
    operator_id: null,
    corrected_at_media_ts: 140,
    original_media_ts: 63,
  });

  ids['c_unverifiable'] = 'vrd_unv';
  L.verdict('vrd_unv', 74, 'Unemployment in Riverbend is at a record low.', 'UNVERIFIABLE', 'spk_ALDER', ['u7'], { confidence: 0.3, confidence_label: 'LOW' });
  L.decision('vrd_unv', 74.2, 'suppressed');

  ids['c_lowconf'] = 'vrd_low';
  L.verdict('vrd_low', 85, 'The library budget has doubled under this council.', 'FALSE', 'spk_BIRCH', ['u8'], { confidence: 0.4, confidence_label: 'LOW' });
  L.decision('vrd_low', 85.2, 'suppressed');

  ids['c_prevetoed'] = 'vrd_pre';
  L.verdict('vrd_pre', 96, 'Alder has never voted to fund the fire department.', 'FALSE', 'spk_BIRCH', ['u9'], {
    explanation: 'Council minutes show three votes in favour.',
  });
  L.decision('vrd_pre', 96.2, 'vetoed');
  L.add('producer.vetoed', 96.2, { target_id: 'vrd_pre', reason_code: 'legal_risk', note: null, aired_duration_s: 0, vetoed_at_media_ts: 96.2 });

  ids['c_killed'] = 'vrd_kill';
  L.verdict('vrd_kill', 107, 'The harbour dredging project came in on budget.', 'TRUE', 'spk_ALDER', ['u11'], {});
  L.decision('vrd_kill', 107.2, 'aired');
  L.decision('vrd_kill', 150, 'killed');

  ids['c_reassigned'] = 'vrd_re';
  L.verdict('vrd_re', 118, 'Riverbend schools gained two hundred teachers since the last election.', 'TRUE', null, ['u12'], {});
  L.decision('vrd_re', 118.2, 'aired');
  L.add('speaker.reassigned', 125, { diarization_id: 3, from_roster_id: null, to_roster_id: 'spk_BIRCH' });

  // ── Rhetoric, context, claim.unrated ────────────────────────────────────────
  ids['r_straw'] = 'rhe_straw';
  L.add(
    'rhetoric.finding',
    140,
    {
      technique: 'straw_man',
      speaker_roster_id: 'spk_ALDER',
      target_roster_id: 'spk_BIRCH',
      source_utterance_ids: ['u14', 'u9'],
      summary: 'Recast the opponent as opposed to all building.',
      quoted_span: { event_id: 'u14', text: 'my opponent thinks the city should just stop building anything at all', media_ts: 133 },
      referent_span: { event_id: 'u8', text: 'The library budget has doubled under this council.', media_ts: 67 },
      confidence: 0.9,
      confidence_label: 'HIGH',
      lens_votes: { detector: true, steelman: true, receipts: true },
    },
    'rhe_straw',
  );
  L.decision('rhe_straw', 140.2, 'aired', 'rhetoric', 5000);

  ids['r_gish'] = 'rhe_gish';
  L.add(
    'rhetoric.finding',
    156,
    { technique: 'gish_gallop', speaker_roster_id: 'spk_BIRCH', claims_per_minute: 7.5, unsupported_ratio: 0.6, window_s: 120, confidence: 0.7, confidence_label: 'MEDIUM' },
    'rhe_gish',
  );
  L.decision('rhe_gish', 156.2, 'aired_marked', 'rhetoric');

  ids['x_context'] = 'ctx_budget';
  L.add(
    'context.bubble',
    32,
    {
      kind: 'topic_context',
      subject_roster_id: null,
      topic: 'city budget',
      headline: 'Riverbend budgets on a fiscal year from July',
      detail: 'Figures quoted in this debate may mix fiscal and calendar years.',
      source: { url: 'https://records.example.org/budget-calendar', title: 'Budget calendar', publisher: 'records.example.org' },
      confidence: 0.8,
      relevance: 0.9,
    },
    'ctx_budget',
  );
  L.decision('ctx_budget', 32.2, 'aired', 'context');

  ids['u_event'] = 'unr_1';
  L.add(
    'claim.unrated' as never,
    101,
    {
      claim: 'My opponent will raise your taxes the minute he is in.',
      reason: 'A prediction about the future, not a checkable fact.',
      source_utterance_ids: ['u10'],
    } as never,
    'unr_1',
  );

  L.add('session.ended', 210, { reason: 'media_ended', duration_s: 210, utterance_count: 15 });
  return { events: L.events, ids };
}

/**
 * The demo debate plus the cases the page needs to be looked at properly: a figure shared by
 * the claim and a source's quote (so the receipt has a highlight), a previous fact-check
 * (current and stale), a FALSE and a SUBSTANTIALLY TRUE that stand, a split panel that aired
 * normally (its receipt is the source's headline, not a passage), a background note about a
 * speaker, and a source with no quote. Not the committed
 * fixture: `scripts/make-log-fixture.ts --gallery --db X` loads it for looking at.
 */
export function buildGalleryScenario(): Scenario {
  const base = buildScenario();
  const L = new Log();
  L.resume(base.events.slice(0, -1)); // everything but session.ended
  const ids = { ...base.ids };

  L.utterance('u16', 158, 166, 1, 'spk_ALDER', 'Alder', 'Permit wait times fell to 14 days in 2026, down from 31 days in 2023.');
  L.utterance('u17', 168, 176, 2, 'spk_BIRCH', 'Birch', 'Property taxes rose 12 percent last year, and nobody on this council blinked.');
  L.utterance('u18', 178, 186, 1, 'spk_ALDER', 'Alder', 'Our transit ridership grew 8 percent last year.');
  L.utterance('u19', 188, 196, 1, 'spk_ALDER', 'Alder', 'The harbour fund has never once run a deficit.');
  L.utterance('u20', 198, 206, 2, 'spk_BIRCH', 'Birch', 'I have sat on this council since 2019 and I have seen how it works.');

  ids['g_permit'] = 'vrd_permit';
  L.verdict('vrd_permit', 164, 'Permit wait times fell to 14 days in 2026, down from 31 days in 2023.', 'TRUE', 'spk_ALDER', ['u16'], {
    explanation: 'The permit office reports a median of 14 days in 2026 and 31 in 2023.',
    claim_label: 'Permit waits cut to 14 days',
    sources: [
      {
        url: 'https://permits.example.gov/waits',
        title: 'Building permit processing report',
        publisher: 'Harbor Municipal Data Office',
        published: '2026-08-14',
        quote: 'The median wait for a building permit was 14 days in 2026, against 31 days in 2023.',
      } as never,
      { url: 'https://civic.example.org/permits', title: 'Permits, explained', publisher: 'Alder Civic Review', published: '2026-09-02' },
      { url: 'https://records.example.org/permits', title: 'Permit statistics', publisher: 'records.example.org', published: '2026-07-01' },
    ],
    prior_check: { publisher: 'Lantern Check', rating: 'Mostly true', url: 'https://lantern.example.org/permit-waits', review_date: '2026-09-05', stale: false },
  });
  L.decision('vrd_permit', 164.2, 'aired');

  ids['g_taxes'] = 'vrd_taxes';
  L.verdict('vrd_taxes', 174, 'Property taxes rose 12 percent last year.', 'FALSE', 'spk_BIRCH', ['u17'], {
    explanation: 'The average bill rose 4 percent; 12 percent was only the cap.',
    claim_label: 'Property taxes up 12 percent',
    sources: [
      {
        url: 'https://assessor.example.gov/tax-bills-2026',
        title: 'Tax bill summary',
        publisher: 'Riverbend Assessor',
        published: '2026-05-20',
        quote: 'Residents saw an average increase of 4 percent; no category could exceed 12 percent.',
      } as never,
    ],
    prior_check: { publisher: 'Lantern Check', rating: 'Mostly false', url: 'https://lantern.example.org/property-taxes', review_date: '2023-03-11', stale: true },
    confidence: 0.81,
    confidence_label: 'HIGH',
  });
  L.decision('vrd_taxes', 174.2, 'aired');

  ids['g_transit'] = 'vrd_transit';
  L.verdict('vrd_transit', 184, 'Transit ridership grew 8 percent last year.', 'SUBSTANTIALLY TRUE', 'spk_ALDER', ['u18'], {
    explanation: 'Ridership rose 7.8 percent, which rounds to the figure claimed.',
    claim_label: 'Ridership up 8 percent',
    sources: [
      {
        url: 'https://transit.example.gov/ridership',
        title: 'Annual ridership',
        publisher: 'Riverbend Transit Board',
        published: '2026-07-09',
        quote: 'Annual ridership rose 8 percent over the prior year, to 4.2 million trips.',
      } as never,
    ],
    confidence: 0.83,
    confidence_label: 'HIGH',
  });
  L.decision('vrd_transit', 184.2, 'aired');

  ids['g_fund'] = 'vrd_fund';
  L.verdict('vrd_fund', 194, 'The harbour fund has never run a deficit.', 'SUBSTANTIALLY TRUE', 'spk_ALDER', ['u19'], {
    explanation: 'One audited year shows a small shortfall covered by a transfer.',
    claim_label: 'Harbour fund never in deficit',
    panel: { outcome: 'split', lens_verdicts: { refute: 'MISLEADING', sourcing: 'SUBSTANTIALLY TRUE', framing: 'SUBSTANTIALLY TRUE' } },
    sources: [
      {
        url: 'https://civic.example.org/harbour-fund-audit',
        title: 'Harbour fund ends one year short, covered by a council transfer',
        publisher: 'Alder Civic Review',
        published: '2025-11-03',
        quote: 'Harbour fund ends one year short, covered by a council transfer',
        quote_is_title: true,
      } as never,
    ],
    confidence: 0.77,
    confidence_label: 'MEDIUM',
  });
  L.decision('vrd_fund', 194.2, 'aired');

  ids['g_context'] = 'ctx_council';
  L.add(
    'context.bubble',
    203,
    {
      kind: 'record_context',
      subject_roster_id: 'spk_BIRCH',
      topic: 'Council record',
      headline: 'Birch has sat on the council since 2019',
      detail: 'Council minutes list Birch as a member for seven consecutive sessions.',
      source: { url: 'https://council.example.gov/members', title: 'Council members', publisher: 'Riverbend Council Clerk', published: '2024' },
      confidence: 0.8,
      relevance: 0.9,
    },
    'ctx_council',
  );
  L.decision('ctx_council', 203.2, 'aired', 'context');

  L.add('session.ended', 210, { reason: 'media_ended', duration_s: 210, utterance_count: 20 });
  return { events: L.events, ids };
}
