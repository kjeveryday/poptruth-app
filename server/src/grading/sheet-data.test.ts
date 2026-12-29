// ── Tests: the grading sheet's data ───────────────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { computeLog } from '../log/projection.ts';
import { findVerdict } from '../log/server.ts';
import { buildSheetData, type SheetUnrated, type SheetVerdict } from './sheet-data.ts';
import { FLAGS_ID, INTERESTED_ID, SCRIPT_CLAIM, SESSION, buildSheetScenario } from './test-events.ts';

const { events, ids } = buildSheetScenario();
const data = buildSheetData(SESSION, events);
const verdicts = data.items.filter((i): i is SheetVerdict => i.kind === 'verdict');
const unrated = data.items.filter((i): i is SheetUnrated => i.kind === 'unrated');
const byId = (id: string) => {
  const item = data.items.find((i) => i.id === id);
  assert.ok(item, `expected item ${id}`);
  return item;
};

describe('buildSheetData', () => {
  test('every verdict id is the log page claim id, and every log verdict is on the sheet', () => {
    const projection = computeLog(SESSION, events, { audience: 'operator' });
    for (const v of verdicts) assert.ok(findVerdict(projection, v.id), `${v.id} is a log page claim`);
    const logIds = projection.turns.flatMap((t) => t.utterances.flatMap((u) => u.items.filter((i) => i.kind === 'verdict').map((i) => i.id)));
    assert.deepEqual(verdicts.map((v) => v.id).sort(), [...logIds].sort());
    assert.equal(data.counts.verdicts, verdicts.length);
  });

  test('items are in the order they were said', () => {
    const at = data.items.map((i) => i.said_at);
    assert.deepEqual(at, [...at].sort((a, b) => a - b));
  });

  test('UNVERIFIABLE and suppressed ratings are not-rated items, never verdicts', () => {
    assert.ok(verdicts.every((v) => v.verdict !== 'UNVERIFIABLE'));
    const unv = byId(ids['c_unverifiable']!) as SheetUnrated;
    assert.equal(unv.kind, 'unrated');
    assert.equal(unv.prepared_verdict, 'UNVERIFIABLE');
    const low = byId(ids['c_lowconf']!) as SheetUnrated;
    assert.equal(low.reason_code, 'low_confidence');
    assert.equal(low.prepared_verdict, 'FALSE');
  });

  test('a claim.unrated keeps its recorded reason code and the log wording', () => {
    const u = byId(INTERESTED_ID) as SheetUnrated;
    assert.equal(u.reason_code, 'only_interested');
    assert.match(u.reason, /stake in the race/);
    assert.equal(u.claim, SCRIPT_CLAIM);
    assert.equal(u.speaker?.label, 'Birch');
    assert.deepEqual(u.line_ids, ['u17']);
    assert.equal(u.prepared_verdict, null);
    assert.equal(unrated.length, data.counts.unrated);
  });

  test('receipts carry every flag from the record', () => {
    const v = byId(FLAGS_ID) as SheetVerdict;
    const [headline, own, wire] = v.sources;
    assert.equal(headline?.headline, true);
    assert.equal(headline?.quote, 'Ridership up nearly a third, agency finds');
    assert.deepEqual([own?.self_reported, own?.interested, own?.title_self_reported, own?.quote], [true, true, true, null]);
    assert.deepEqual([wire?.tier, wire?.headline, wire?.self_reported, wire?.interested], [2, false, false, false]);
    assert.equal(wire?.snippet, 'Boardings rose 31 percent.');
  });

  test('a verdict carries the facts a grader needs', () => {
    const v = byId(FLAGS_ID) as SheetVerdict;
    assert.equal(v.speaker.label, 'Alder');
    assert.equal(v.verdict, 'SUBSTANTIALLY TRUE');
    assert.equal(v.outcome, 'unanimous');
    assert.deepEqual(Object.keys(v.lens_verdicts), ['refute', 'sourcing', 'framing']);
    assert.equal(v.confidence_label, 'HIGH');
    assert.equal(v.explanation, 'The agency reports a 31 percent rise.');
    assert.equal(v.said_at, 160);
    assert.deepEqual(v.line_ids, ['u16']);
    assert.equal(v.status, 'standing');
    assert.equal(v.aired, true);
  });

  test('latency is line arrival to verdict, by wall clock', () => {
    // The fixture stamps emitted_at at media time, so line u16 (160 s) to the verdict (175 s) is 15 s.
    assert.equal((byId(FLAGS_ID) as SheetVerdict).latency_s, 15);
  });

  test('retracted and corrected verdicts say so', () => {
    assert.equal((byId(ids['c_held_veto']!) as SheetVerdict).status, 'retracted');
    const pre = byId(ids['c_prevetoed']!) as SheetVerdict;
    assert.deepEqual([pre.status, pre.aired], ['retracted', false]);
    const corr = byId(ids['c_corrected']!) as SheetVerdict;
    assert.deepEqual([corr.status, corr.verdict, corr.corrected_to], ['corrected', 'FALSE', 'TRUE']);
  });

  test('a reassigned voice is graded under its final speaker, and says who it aired as', () => {
    const v = byId(ids['c_reassigned']!) as SheetVerdict;
    assert.equal(v.speaker.label, 'Birch');
    assert.equal(v.aired_speaker, 'unattributed');
    assert.equal(data.lines.find((l) => l.id === 'u12')?.live_label, 'Unknown');
    assert.equal((byId(FLAGS_ID) as SheetVerdict).aired_speaker, null, 'null when unchanged');
    assert.equal(data.lines.find((l) => l.id === 'u16')?.live_label, null);
  });

  test('the transcript is complete and each line names the items it produced', () => {
    const utterances = events.filter((e) => e.type === 'utterance');
    assert.equal(data.lines.length, utterances.length);
    assert.deepEqual(data.lines.find((l) => l.id === 'u16')?.item_ids, [FLAGS_ID]);
    assert.deepEqual(data.lines.find((l) => l.id === 'u17')?.item_ids, [INTERESTED_ID]);
    assert.equal(data.lines.find((l) => l.id === 'u13')?.unreliable, true);
    assert.equal(data.lines.find((l) => l.id === 'u12')?.speaker.label, 'Birch');
  });
});
