// ── Sixth real run: three receipt defects ─────────────────────────────────────
//
// HANDOVER.md §4a / §9 items 2a-2c, as they appeared in the sixth run (2026-10-13):
//   2a  a headline reading "<Name> Falsely Claims ..." was marked as the claimant's own word and
//       could not be quoted, though it says the opposite of the claim;
//   2b  two receipts were stored ending on a fragment where the provider cut the excerpt;
//   2c  a two-part claim aired at 0.92 while the panel said half of it was unsupported.
// Fictional people, publishers and wording; the shapes are the real ones.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import type { RosterEntry, SourceRef } from '../core/envelope.ts';
import { FakeLlmClient, type LlmCallOptions } from '../llm/index.ts';
import { receiptFor } from '../overlay/face.ts';
import { SourceScreen } from './independence.ts';
import {
  computePanelOutcome,
  FRAMING_LENS_SYSTEM_PROMPT,
  REFUTE_LENS_SYSTEM_PROMPT,
  SonnetVerificationPanel,
  SOURCING_LENS_SYSTEM_PROMPT,
  trimQuoteToWholeWords,
  verifyLensEvidence,
} from './panel.ts';
import { withReceipts } from './track.ts';
import {
  PANEL_CONFIDENCE,
  PANEL_LENSES,
  PARTLY_SUPPORTED_CONFIDENCE_CAP,
  type CandidateClaim,
  type LensResult,
  type PanelLens,
  type VerdictDefect,
} from './types.ts';
import type { Verdict } from '../core/envelope.ts';

const ROSTER: RosterEntry[] = [
  { id: 'spk_MOD', name: 'Moderator', role: 'moderator', bound_diarization_id: 0 },
  { id: 'spk_CAL', name: 'Calloway', full_name: 'Dana Calloway', role: 'participant', bound_diarization_id: 1 },
  { id: 'spk_BRA', name: 'Brandt', full_name: 'Ellis Brandt', role: 'participant', bound_diarization_id: 2 },
];
const screen = new SourceScreen({ roster: ROSTER });

const candidate = (claim: string, over: Partial<CandidateClaim> = {}): CandidateClaim => ({
  claim,
  provisional_verdict: 'TRUE',
  source_utterance_ids: ['evt_1'],
  speaker_roster_id: 'spk_CAL',
  media_ts: 10,
  ...over,
});

const lensOk = (verdict: Verdict, extra: Record<string, unknown> = {}) => ({
  type: 'success' as const,
  data: { verdict, reasoning: 'reasoning', evidence_source: 0, evidence_quote: '', unsupported_part: '', ...extra },
});

// ── 2a: a headline that disputes the claim is evidence, not the claimant's word ─

describe('2a: the title gate keeps a headline that reports the claim as false', () => {
  const claim = 'Calloway erased medical debt';
  const DISPUTING = "Dana Calloway Falsely Claims She 'Erased' $700 Million in Medical Debt: The Real Figure Is Much Smaller";
  const titled = (title: string): SourceRef => ({
    url: 'https://desk.example/2026/08/calloway-medical-debt',
    publisher: 'desk.example',
    title,
    snippet: 'The county set aside a few million dollars for the program. By the time she left the post, the debt retired was a fraction of the goal.',
  });
  const stance = (title: string, claimText = claim) => screen.screen({ claim: claimText, speaker_roster_id: 'spk_CAL' }, [titled(title)]).sources[0]!;

  test('the sixth run\'s shape: "<Name> Falsely Claims ..." is marked as disputing, not self-reported', () => {
    const s = stance(DISPUTING);
    assert.equal(s.title_self_reported, undefined);
    assert.equal(s.title_disputes_claimant, true);
    assert.equal(s.self_reported, undefined);
  });

  test('a judgement outside the reported clause disputes it too', () => {
    for (const title of [
      'Calloway says she erased $700M in medical debt. That claim is misleading',
      'Misleading: Calloway says she erased $700M in medical debt',
      'Calloway claims she erased $700M in medical debt, but county records contradict her',
      'Calloway touts erasing $700M in medical debt — the numbers are exaggerated',
    ]) {
      const s = stance(title);
      assert.equal(s.title_disputes_claimant, true, title);
      assert.equal(s.title_self_reported, undefined, title);
    }
  });

  test('not over-corrected: "<Name> says ..." is still the claimant\'s own word', () => {
    for (const title of [
      'Calloway says she erased $700M in medical debt',
      'Fact check: Calloway says she erased $700M in medical debt',
      // The judgement is inside what Calloway said: still her talking.
      'Calloway says critics are wrong about her medical debt program',
    ]) {
      const s = stance(title);
      assert.equal(s.title_self_reported, true, title);
      assert.equal(s.title_disputes_claimant, undefined, title);
    }
  });

  test('a disputing headline about a different assertion is not a finding on this claim', () => {
    const s = stance('Calloway falsely claims Brandt raised property taxes twice');
    assert.equal(s.title_disputes_claimant, undefined);
    assert.equal(s.title_self_reported, true);
  });

  test('a headline that judges the claim without reporting it is left unmarked, as before', () => {
    const s = stance("Calloway's medical debt figure is overstated, county records show");
    assert.equal(s.title_disputes_claimant, undefined);
    assert.equal(s.title_self_reported, undefined);
  });

  test('the gate accepts the disputing headline as a receipt from the title', () => {
    const source = stance(DISPUTING);
    const sink: VerdictDefect[] = [];
    const r = verifyLensEvidence('refute', { evidence_source: 1, evidence_quote: "Dana Calloway Falsely Claims She 'Erased' $700 Million in Medical Debt" }, [source], claim, (d) => sink.push(d));
    assert.deepEqual(sink, []);
    assert.equal(r?.from_title, true);
    assert.equal(r?.quote, "Dana Calloway Falsely Claims She 'Erased' $700 Million in Medical Debt");
  });

  test('the lenses are told the headline disputes the claimant, and the receipt reaches the source list', async () => {
    const source = stance(DISPUTING);
    const fake = new FakeLlmClient(
      PANEL_LENSES.map(() => lensOk('MISLEADING', { evidence_source: 1, evidence_quote: 'Falsely Claims She ‘Erased’ $700 Million in Medical Debt' })),
    );
    const result = await new SonnetVerificationPanel(fake).run(candidate(claim, { provisional_verdict: 'UNVERIFIABLE' }), [source]);
    const user = (fake.calls[0] as LlmCallOptions).messages[0]!.content as string;
    assert.match(user, /NOTE: HEADLINE DISPUTES THE CLAIMANT/);
    assert.doesNotMatch(user, /SELF-REPORTED/);
    assert.equal(result.receipts?.length, 1);
    const [first] = withReceipts([source], result.receipts!);
    assert.equal(first!.quote_is_title, true);
    assert.equal(first!.title_disputes_claimant, true);
  });
});

// ── 2b: no receipt starts or ends on part of a word ───────────────────────────

describe('2b: a receipt is trimmed to whole words before it is stored', () => {
  const claim = 'Calloway gave free eye exams to children';
  const multiPart =
    'Free eye exams: As health director for the city and then the county, Calloway partnered with the nonprofit Clear Sight to connect st... … - **Free eye exams**: As health director for the city and then the county, Calloway partnered with the nonprofit Clear Sight to con... … Clear Sight says more than 4,000 pairs went to city students';
  const ranked =
    "Brandt was ranked by the Institute for Legislative Results at two state universities as the region's most effective House Re...";

  const gate = (snippet: string, quote: string, sink: VerdictDefect[] = [], over: Partial<SourceRef> = {}) =>
    verifyLensEvidence(
      'sourcing',
      { evidence_source: 1, evidence_quote: quote },
      [{ url: 'https://news.example/a', publisher: 'news.example', snippet, ...over }],
      claim,
      (d) => sink.push(d),
    );

  test('the sixth run\'s first shape: a quote that runs into the provider\'s cut ("...to connect st")', () => {
    const r = gate(multiPart, 'Calloway partnered with the nonprofit Clear Sight to connect st');
    assert.equal(r?.quote, 'Calloway partnered with the nonprofit Clear Sight to connect');
  });

  test('the sixth run\'s second shape: a quote ending on the cut word itself ("...most effective House Re")', () => {
    const r = gate(ranked, "Brandt was ranked by the Institute for Legislative Results at two state universities as the region's most effective House Re");
    assert.equal(r?.quote, "Brandt was ranked by the Institute for Legislative Results at two state universities as the region's most effective House");
  });

  test('why a8f9464 did not catch them: it tidied only what the card shows; the stored quote kept the fragment', () => {
    // The card face trims for display (overlay/face.ts) ...
    const raw = "the region's most effective House Re";
    assert.doesNotMatch(receiptFor(claim, [{ url: 'https://n.example', publisher: 'n', snippet: ranked, quote: raw }])!.quote!, /\bRe\b/);
    // ... but the verdict event's `sources[].quote`, which the record keeps and every other reader
    // uses, was the lens's quote as given. It is now whole words before it is stored.
    const r = gate(ranked, "as the region's most effective House Re");
    const [stored] = withReceipts([{ url: 'https://n.example', publisher: 'n', snippet: ranked }], [r!]);
    assert.equal(stored!.quote, "as the region's most effective House");
  });

  test('a quote that starts inside a word loses the partial word', () => {
    const r = gate('...ructured the county clinic network after the state takeover ended', 'ructured the county clinic network after the state takeover');
    assert.equal(r?.quote, 'the county clinic network after the state takeover');
    assert.equal(
      trimQuoteToWholeWords('the old department was restructured from top to bottom', 'Calloway said the old department was restructured from top to bottom.'),
      'the old department was restructured from top to bottom',
    );
    assert.equal(trimQuoteToWholeWords('ructured from top to bottom', 'it was restructured from top to bottom'), 'from top to bottom');
  });

  test('a number is never cut short: "$700,0" does not become "$700"', () => {
    const out = trimQuoteToWholeWords('the program set out to retire up to $700,0', 'the program set out to retire up to $700,000 in old bills');
    assert.equal(out, 'the program set out to retire up to');
  });

  test('a quote carrying the provider\'s marker keeps only what precedes it, in whole words', () => {
    assert.equal(trimQuoteToWholeWords('appointed her Health Officer and Executive Director o...', 'appointed her Health Officer and Executive Director o...'), 'appointed her Health Officer and Executive Director');
    assert.equal(
      trimQuoteToWholeWords('to connect st... … - **Free eye exams**: As health director', multiPart),
      'to connect',
    );
    // A finished sentence before the marker is whole.
    assert.equal(trimQuoteToWholeWords('The board voted 7-2 to restore the route....', 'The board voted 7-2 to restore the route.... More'), 'The board voted 7-2 to restore the route.');
  });

  test('a whole quote is stored unchanged', () => {
    const snippet = "Brandt won a seat held by the other party in 2018 and hasn't lost since, including a hard primary against a fello...";
    const q = "Brandt won a seat held by the other party in 2018 and hasn't lost since";
    assert.equal(gate(snippet, q)?.quote, q);
    const spaced = 'the county set out to retire up to $700 million ...';
    assert.equal(gate(spaced, 'the county set out to retire up to $700 million')?.quote, 'the county set out to retire up to $700 million');
  });

  test('too little left once trimmed: the quote is discarded and logged', () => {
    const sink: VerdictDefect[] = [];
    assert.equal(gate('...ructured the clinic net...', 'ructured the clinic net', sink), undefined);
    assert.equal(sink[0]!.kind, 'quote_unverified');
    assert.match(sink[0]!.detail, /whole words/);
  });

  test('a headline cut by the provider is trimmed the same way', () => {
    const title = "Calloway's record, from city clinics to the co...";
    const r = gate('unrelated excerpt text here', "Calloway's record, from city clinics to the co", [], { title });
    assert.equal(r?.from_title, true);
    assert.equal(r?.quote, "Calloway's record, from city clinics to the");
  });

  test('every stored receipt is still a verbatim part of its source, and never starts or ends mid-word', () => {
    const cases: Array<[string, string]> = [
      [multiPart, 'Calloway partnered with the nonprofit Clear Sight to con'],
      [multiPart, 'nonprofit Clear Sight to connect st... … - **Free eye exams**'],
      [ranked, "ked by the Institute for Legislative Results at two state universities as the region's most effective House Re"],
    ];
    for (const [snippet, quote] of cases) {
      const r = gate(snippet, quote);
      assert.ok(r, quote);
      const at = snippet.indexOf(r.quote);
      assert.ok(at !== -1, `verbatim: ${r.quote}`);
      assert.doesNotMatch(snippet.slice(at - 1, at), /[\p{L}\p{N}]/u, `starts whole: ${r.quote}`);
      assert.doesNotMatch(snippet.slice(at + r.quote.length, at + r.quote.length + 1), /[\p{L}\p{N}.…]/u, `ends whole: ${r.quote}`);
    }
  });
});

// ── 2c: an unsupported part caps the confidence ───────────────────────────────

describe('2c: a claim with an unsupported part does not air at full confidence', () => {
  const claim = "Calloway's health department gave free eye exams to children and fought the chemical plants";
  const lens = (l: PanelLens, verdict: Verdict, unsupported?: string): LensResult => ({
    lens: l,
    verdict,
    reasoning: `${l} reasoning`,
    errored: false,
    receipts: [{ source_index: 0, quote: 'partnered with the nonprofit Clear Sight' }],
    ...(unsupported !== undefined ? { unsupported_part: unsupported } : {}),
  });

  test('the sixth run\'s shape: unanimous SUBSTANTIALLY TRUE, one lens names the unconfirmed half → capped', () => {
    const r = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [
        lens('refute', 'SUBSTANTIALLY TRUE'),
        lens('sourcing', 'SUBSTANTIALLY TRUE', 'fought the chemical plants'),
        lens('framing', 'TRUE'),
      ],
      sourcesEmpty: false,
      claim,
    });
    assert.equal(r.dropped, false);
    assert.equal(r.outcome, 'unanimous');
    assert.equal(r.verdict, 'SUBSTANTIALLY TRUE');
    assert.equal(r.confidence, PARTLY_SUPPORTED_CONFIDENCE_CAP);
    assert.ok(r.confidence < PANEL_CONFIDENCE.unanimous);
    assert.ok(r.confidence < 0.75, 'below the verdict track\'s air threshold: it airs marked, not clean');
    assert.equal(r.confidence_label, 'MEDIUM');
    assert.equal(r.unsupported_part, 'fought the chemical plants');
  });

  test('every part supported: full confidence, no field', () => {
    const r = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lens('refute', 'TRUE'), lens('sourcing', 'TRUE'), lens('framing', 'TRUE')],
      sourcesEmpty: false,
      claim,
    });
    assert.equal(r.confidence, PANEL_CONFIDENCE.unanimous);
    assert.equal('unsupported_part' in r, false);
  });

  test('the claim\'s own words are preferred; a paraphrase still caps', () => {
    const results = [
      lens('refute', 'SUBSTANTIALLY TRUE', 'the chemical plants half'),
      lens('sourcing', 'SUBSTANTIALLY TRUE'),
      lens('framing', 'SUBSTANTIALLY TRUE', 'fought the chemical plants'),
    ];
    const r = computePanelOutcome({ provisionalVerdict: 'TRUE', lensResults: results, sourcesEmpty: false, claim });
    assert.equal(r.unsupported_part, 'fought the chemical plants');
    const only = computePanelOutcome({ provisionalVerdict: 'TRUE', lensResults: results.slice(0, 2).concat(lens('framing', 'TRUE')), sourcesEmpty: false, claim });
    assert.equal(only.unsupported_part, 'the chemical plants half');
    assert.equal(only.confidence, PARTLY_SUPPORTED_CONFIDENCE_CAP);
  });

  test('the cap only ever lowers: an overturn is capped, the no-evidence cap still wins', () => {
    const overturned = computePanelOutcome({
      provisionalVerdict: 'FALSE',
      lensResults: [lens('refute', 'TRUE', 'fought the chemical plants'), lens('sourcing', 'TRUE'), lens('framing', 'TRUE')],
      sourcesEmpty: false,
      claim,
    });
    assert.equal(overturned.outcome, 'overturned');
    assert.equal(overturned.confidence, PARTLY_SUPPORTED_CONFIDENCE_CAP);
    const empty = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lens('refute', 'TRUE', 'fought the chemical plants'), lens('sourcing', 'TRUE'), lens('framing', 'TRUE')],
      sourcesEmpty: true,
      claim,
    });
    assert.equal(empty.confidence, 0.6);
  });

  test('a part named only by a dissenting lens is not this verdict\'s gap (the split already marks it)', () => {
    const r = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lens('refute', 'FALSE', 'fought the chemical plants'), lens('sourcing', 'TRUE'), lens('framing', 'TRUE')],
      sourcesEmpty: false,
      claim,
    });
    assert.equal(r.outcome, 'split');
    assert.equal(r.confidence, PANEL_CONFIDENCE.split);
    assert.equal('unsupported_part' in r, false);
  });

  test('through the real panel: the structured field, not the reasoning, decides', async () => {
    const reasoning = 'The eye exams check out; nothing in the excerpts confirms the chemical plants half.';
    // The same prose with an empty field: full confidence. The prose is never parsed.
    const prose = new FakeLlmClient(PANEL_LENSES.map(() => lensOk('SUBSTANTIALLY TRUE', { reasoning })));
    const uncapped = await new SonnetVerificationPanel(prose).run(candidate(claim), [{ url: 'https://n.example', publisher: 'n', snippet: 'x' }]);
    assert.equal(uncapped.confidence, PANEL_CONFIDENCE.unanimous);

    const fake = new FakeLlmClient(
      PANEL_LENSES.map((l) => lensOk('SUBSTANTIALLY TRUE', { reasoning, unsupported_part: l === 'sourcing' ? 'fought the chemical plants' : '  ' })),
    );
    const r = await new SonnetVerificationPanel(fake).run(candidate(claim), [{ url: 'https://n.example', publisher: 'n', snippet: 'x' }]);
    assert.equal(r.confidence, PARTLY_SUPPORTED_CONFIDENCE_CAP);
    assert.equal(r.unsupported_part, 'fought the chemical plants');
    const schema = fake.calls[0]!.outputSchema.schema as { required: string[] };
    assert.ok(schema.required.includes('unsupported_part'));
  });

  test('a lens that omits the field keeps its vote and caps nothing', async () => {
    const fake = new FakeLlmClient(PANEL_LENSES.map(() => ({ type: 'success' as const, data: { verdict: 'TRUE', reasoning: 'r' } })));
    const r = await new SonnetVerificationPanel(fake).run(candidate(claim), [{ url: 'https://n.example', publisher: 'n', snippet: 'x' }]);
    assert.equal(r.dropped, false);
    assert.equal(r.confidence, PANEL_CONFIDENCE.unanimous);
  });

  test('every lens prompt asks for the unsupported part', () => {
    for (const prompt of [REFUTE_LENS_SYSTEM_PROMPT, SOURCING_LENS_SYSTEM_PROMPT, FRAMING_LENS_SYSTEM_PROMPT]) {
      assert.match(prompt, /"unsupported_part"/);
      assert.match(prompt, /copied exactly from the CLAIM line/);
    }
  });
});
