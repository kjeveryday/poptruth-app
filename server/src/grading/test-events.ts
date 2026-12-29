// ── Grading sheet — fictional events for its tests ────────────────────────────
//
// The log's demo debate (log/test-events.ts: Riverbend, Alder vs Birch, all invented)
// plus what the sheet in particular has to show: a verdict whose receipts carry every
// flag, a later transcript line so latency has something to measure, a `claim.unrated`
// with a recorded reason code, and a claim whose text would end a <script> early if it
// were inlined carelessly. Nothing here is real.

import type { Envelope } from '../core/envelope.ts';
import { Log, buildScenario } from '../log/test-events.ts';

export { SESSION } from '../log/test-events.ts';

export const FLAGS_ID = 'vrd_flags';
export const INTERESTED_ID = 'unr_interested';
export const SCRIPT_CLAIM = 'The bond measure </script><b>passed</b> twice.';

export function buildSheetScenario(): { events: Envelope[]; ids: Record<string, string> } {
  const base = buildScenario();
  const L = new Log();
  L.resume(base.events.filter((e) => e.type !== 'session.ended'));

  L.utterance('u16', 160, 166, 1, 'spk_ALDER', 'Alder', 'Transit ridership rose by a third over two years.');
  L.utterance('u17', 167, 172, 2, 'spk_BIRCH', 'Birch', 'The bond measure passed twice, and nobody asked the voters.');
  L.verdict(FLAGS_ID, 175, 'Transit ridership in Riverbend rose by a third over two years.', 'SUBSTANTIALLY TRUE', 'spk_ALDER', ['u16'], {
    explanation: 'The agency reports a 31 percent rise.',
    sources: [
      {
        url: 'https://transit.example.org/ridership',
        title: 'Ridership up nearly a third, agency finds',
        publisher: 'transit.example.org',
        published: '2026-08-01',
        snippet: 'Ridership up nearly a third, agency finds. Boardings rose 31 percent.',
        quote: 'Ridership up nearly a third, agency finds',
        quote_is_title: true,
      },
      { url: 'https://alder.example.com/record', title: 'Alder says ridership rose', publisher: 'alder.example.com', self_reported: true, interested: true, title_self_reported: true },
      { url: 'https://wire.example.net/transit', title: 'Transit figures', publisher: 'wire.example.net', tier: 2, snippet: 'Boardings rose 31 percent.' },
    ],
  });
  L.decision(FLAGS_ID, 175.2, 'aired');
  L.add(
    'claim.unrated',
    180,
    { claim: SCRIPT_CLAIM, speaker_roster_id: 'spk_BIRCH', source_utterance_ids: ['u17'], reason: 'only_interested' },
    INTERESTED_ID,
  );
  L.add('session.ended', 210, { reason: 'media_ended', duration_s: 210, utterance_count: 17 });
  return { events: L.events, ids: { ...base.ids, c_flags: FLAGS_ID, u_interested: INTERESTED_ID } };
}
