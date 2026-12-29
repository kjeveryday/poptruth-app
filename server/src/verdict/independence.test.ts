// ── Evidence independent of the speaker ────────────────────────────────────────
//
// Fictional people and publishers throughout. The cases are shaped like what the first real
// debate produced: a claim "verified" by an interview with the claimant, by a news line that
// only reports the claimant's own statement, and by a side's own repost.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { RosterEntry, SourceRef } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { loadSourceBlocklist } from './blocklist.ts';
import { independenceShortfall, SourceScreen } from './independence.ts';
import { SonnetVerificationPanel, verifyLensEvidence } from './panel.ts';
import type { CandidateClaim, VerdictDefect } from './types.ts';

const ROSTER: RosterEntry[] = [
  { id: 'spk_MOD', name: 'Moderator', role: 'moderator', bound_diarization_id: 0 },
  { id: 'spk_CAL', name: 'Calloway', full_name: 'Dana Calloway', role: 'participant', bound_diarization_id: 1 },
  { id: 'spk_BRA', name: 'Brandt', full_name: 'Ellis Brandt', role: 'participant', bound_diarization_id: 2 },
];

const rules = loadSourceBlocklist().interestedClass;
const screen = new SourceScreen({ roster: ROSTER, rules });

const src = (over: Partial<SourceRef> & { url: string }): SourceRef => ({ publisher: 'p', ...over });

function check(claim: string, speaker: string | null, sources: SourceRef[], s: SourceScreen = screen) {
  return s.screen({ claim, speaker_roster_id: speaker }, sources);
}

describe('self_reported: the excerpt only reports the claimant', () => {
  const claim = 'Calloway has visited a hundred cities and held 475 public events.';

  test('an outlet reporting the claimant\'s own figure ("Calloway said ...")', () => {
    const r = check(claim, 'spk_CAL', [
      src({ url: 'https://paper.example/a', snippet: 'Calloway said she visited 110 cities and hosted more than 500 events.' }),
    ]);
    assert.equal(r.sources[0]!.self_reported, true);
  });

  test('...whatever the reporting verb or word order', () => {
    const snippets = [
      'According to Calloway, the county has 475 public events on the calendar.',
      '“We held 475 public events,” said Calloway.',
      '“We held 475 public events,” said Rep. Calloway.',
      'Dana Calloway told reporters that the campaign visited a hundred cities.',
      'Calloway, a former mayor, claimed 475 public events across a hundred cities.',
    ];
    for (const snippet of snippets) {
      const r = check(claim, 'spk_CAL', [src({ url: 'https://paper.example/x', snippet })]);
      assert.equal(r.sources[0]!.self_reported, true, snippet);
    }
  });

  test('an interview in the claimant\'s own voice, on a page that names the claimant', () => {
    const r = check('Calloway saw a ten-year gap in life expectancy fifteen minutes from her childhood home.', 'spk_CAL', [
      src({
        url: 'https://magazine.example/interview/life-and-work-with-dana-calloway',
        title: 'Life & Work with Dana Calloway',
        snippet: 'I did not have the language for it, but I could see ten years of life expectancy in the fifteen minutes it took me to drive there.',
      }),
    ]);
    assert.equal(r.sources[0]!.self_reported, true);
  });

  test('the claimant\'s own website', () => {
    const r = check('Calloway cut the permit backlog by half.', 'spk_CAL', [
      src({ url: 'https://dana-calloway.example/' }), // not a name pattern we know
      src({ url: 'https://danacalloway.example/record', snippet: 'The backlog was cut by half.' }),
      src({ url: 'https://calloway.house.gov/press', snippet: 'Rep. Calloway cut the permit backlog by half.' }),
    ]);
    assert.equal(r.sources[1]!.self_reported, true);
    assert.equal(r.sources[1]!.interested, true);
    assert.equal(r.sources[2]!.self_reported, true, 'a member\'s official page is the member vouching for themselves');
  });

  test('NOT marked: a report of a fact, a different person\'s statement, an independent figure', () => {
    const cases: Array<[string, string]> = [
      ['Calloway flipped a seat.', 'Calloway flipped a Republican-held House seat in suburban Riverbend in 2018.'],
      ['Calloway flipped a seat.', 'Brandt said Calloway flipped a seat that her party had never held.'],
      ['Calloway raised $2 million.', 'The state elections board reports campaign receipts of $2 million for Calloway.'],
      ['Calloway hired three staffers.', 'Calloway added three staffers to the office last spring.'],
    ];
    for (const [claim, snippet] of cases) {
      const r = check(claim, 'spk_CAL', [src({ url: 'https://paper.example/x', snippet })]);
      assert.equal(r.sources[0]!.self_reported, undefined, snippet);
    }
  });

  test('NOT marked: the excerpt also carries the claim in a sentence the claimant did not utter', () => {
    const r = check('The county lost 3,000 manufacturing jobs.', 'spk_CAL', [
      src({
        url: 'https://paper.example/x',
        snippet: 'Calloway said the county was hit hard. The state labor office counted 3,000 fewer manufacturing jobs in the county.',
      }),
    ]);
    assert.equal(r.sources[0]!.self_reported, undefined);
  });

  test('NOT marked: first-person text on a page that never names the claimant', () => {
    const r = check('The clinic closed in 2019.', 'spk_CAL', [
      src({ url: 'https://paper.example/voices', title: 'Neighbours remember the clinic', snippet: 'I was a patient there for years, and I remember the day it closed in 2019.' }),
    ]);
    assert.equal(r.sources[0]!.self_reported, undefined);
  });

  test('an unattributed claim (no known speaker) marks nothing as self-reported', () => {
    const r = check('Calloway said 475 events.', null, [
      src({ url: 'https://paper.example/x', snippet: 'Calloway said she held 475 events.' }),
    ]);
    assert.equal(r.sources[0]!.self_reported, undefined);
  });

  test('the sources come back in the same order, unmarked ones untouched', () => {
    const plain = src({ url: 'https://records.example/a', snippet: 'The records office lists 475 events.' });
    const r = check(claimOf(), 'spk_CAL', [plain, src({ url: 'https://paper.example/b', snippet: 'Calloway said 475 events.' })]);
    assert.equal(r.sources[0], plain);
    assert.equal(r.sources.length, 2);

    function claimOf(): string {
      return 'Calloway held 475 events.';
    }
  });
});

describe('a claim about what the speaker said before', () => {
  test('is recognised from the claim text', () => {
    assert.equal(screen.aboutOwnStatement('Calloway said she would never raise the retirement age.', 'spk_CAL'), true);
    assert.equal(screen.aboutOwnStatement('Calloway promised to close the Eastside clinic.', 'spk_CAL'), true);
    assert.equal(screen.aboutOwnStatement('Calloway closed the Eastside clinic.', 'spk_CAL'), false);
    assert.equal(screen.aboutOwnStatement('Brandt said Calloway closed the clinic.', 'spk_CAL'), false, 'Brandt is the one speaking in that claim');
    assert.equal(screen.aboutOwnStatement('Calloway said she would.', null), false);
  });

  test('her own words stay valid evidence: nothing is marked self_reported on her account', () => {
    const r = check('Calloway said in 2019 that she would never raise the retirement age.', 'spk_CAL', [
      src({ url: 'https://paper.example/2019', snippet: 'Calloway said she would never raise the retirement age.' }),
      src({ url: 'https://calloway.house.gov/statement', snippet: 'I will never raise the retirement age.' }),
    ]);
    assert.equal(r.about_own_statement, true);
    assert.equal(r.sources[0]!.self_reported, undefined);
    assert.equal(r.sources[1]!.self_reported, undefined, 'her own site is the primary record of what she said');
    assert.equal(r.sources[1]!.interested, undefined);
  });

  test('...but a side with a stake is still marked', () => {
    const r = check('Calloway said she would never raise the retirement age.', 'spk_CAL', [
      src({ url: 'https://citizens-for-callowaypac.example/x', snippet: 'Calloway said she would never raise the retirement age.' }),
    ]);
    assert.equal(r.sources[0]!.interested, true);
  });
});

describe('interested: a publisher with a stake in the race', () => {
  const host = (url: string, claimant = 'spk_BRA') => check('Calloway made a secret call.', claimant, [src({ url, snippet: 'text' })]).sources[0]!;

  test('the class rule: sites named for a candidate\'s run, and PACs, on either side alike', () => {
    for (const url of [
      'https://janedoeforsenate.example/news',
      'https://www.sam-roe-4-congress.example/',
      'https://riverbend-first-pac.example/',
      'https://friendsofriverbendsuperpac.example/',
      'https://data.mapleforgovernor.example/x',
    ]) {
      assert.equal(host(url).interested, true, url);
    }
  });

  test('...and does not catch look-alikes or ordinary publishers', () => {
    for (const url of [
      'https://forsenate.example/', // no name before the joiner
      'https://wefor-senate-watch.example/', // hyphen splits the word: "wefor" + "senate" is not name+for+office
      'https://impac.example/', // too short before "pac"
      'https://votesmart.example/',
      'https://electionproject.example/',
      'https://paper.example/for-senate-race-coverage',
      'https://bls.gov/',
    ]) {
      assert.equal(host(url).interested, undefined, url);
    }
  });

  test('a participant\'s own address marks the rival\'s too, as interested', () => {
    const own = host('https://dana-calloway-2026.example/'); // name with a year is not a flat label match
    assert.equal(own.interested, undefined, 'a hyphenated name-year host is not matched (limit of a name pattern)');
    const r = host('https://calloway2026.example/', 'spk_BRA');
    assert.equal(r.interested, true);
    assert.equal(r.self_reported, undefined, 'Brandt is the claimant; this is Calloway\'s site, not his');
    const official = host('https://calloway.senate.gov/x', 'spk_BRA');
    assert.equal(official.interested, true);
    assert.equal(host('https://brandt.house.gov/x', 'spk_CAL').interested, true);
    assert.equal(host('https://energycommerce.house.gov/x', 'spk_CAL').interested, undefined, 'another house.gov page is not marked');
  });

  test('the same rule for both sides: swap the claimant, swap the result', () => {
    const a = check('x', 'spk_CAL', [src({ url: 'https://brandt2026.example/' })]).sources[0]!;
    const b = check('x', 'spk_BRA', [src({ url: 'https://calloway2026.example/' })]).sources[0]!;
    assert.deepEqual({ ...a, url: '' }, { ...b, url: '' });
  });

  test('a domain the session declared, subdomains included, and not look-alikes', () => {
    const declared = new SourceScreen({ roster: ROSTER, rules, interestedDomains: ['advocacy-group.example', ' Another.ORG '] });
    const f = (url: string) => declared.screen({ claim: 'c', speaker_roster_id: 'spk_CAL' }, [src({ url })]).sources[0]!;
    assert.equal(f('https://advocacy-group.example/a').interested, true);
    assert.equal(f('https://www.advocacy-group.example/a').interested, true);
    assert.equal(f('https://another.org/p').interested, true);
    assert.equal(f('https://notadvocacy-group.example/a').interested, undefined);
  });

  test('with no rules loaded, only participants\' sites and declarations apply', () => {
    const bare = new SourceScreen({ roster: ROSTER });
    assert.equal(bare.screen({ claim: 'c', speaker_roster_id: 'spk_CAL' }, [src({ url: 'https://janedoeforsenate.example/' })]).sources[0]!.interested, undefined);
  });
});

describe('independenceShortfall: nothing left to rate against', () => {
  const s = (over: Partial<SourceRef> = {}): SourceRef => ({ url: 'https://x.example/', publisher: 'x', snippet: 'text', ...over });

  test('null when any source with text is unmarked, or when there is no text at all', () => {
    assert.equal(independenceShortfall([s({ self_reported: true }), s()]), null);
    assert.equal(independenceShortfall([]), null);
    assert.equal(independenceShortfall([s({ self_reported: true, snippet: undefined as never })].map(({ snippet: _, ...rest }) => rest)), null);
  });

  test('only_self_reported when every source with text is the claimant\'s word', () => {
    assert.equal(independenceShortfall([s({ self_reported: true }), s({ self_reported: true })]), 'only_self_reported');
  });

  test('only_interested when every one has a stake and none is circular', () => {
    assert.equal(independenceShortfall([s({ interested: true }), s({ interested: true })]), 'only_interested');
  });

  test('a mix reports the circular one', () => {
    assert.equal(independenceShortfall([s({ self_reported: true }), s({ interested: true })]), 'only_self_reported');
    assert.equal(independenceShortfall([s({ self_reported: true, interested: true })]), 'only_self_reported');
  });
});

describe('the panel will not rest a receipt on a marked source', () => {
  const sources: SourceRef[] = [
    { url: 'https://paper.example/a', publisher: 'p', snippet: 'Calloway said she visited 110 cities and hosted more than 500 events.', self_reported: true },
    { url: 'https://side.example/b', publisher: 'q', snippet: 'Brandt privately told supporters he would be in good shape against Calloway.', interested: true },
    { url: 'https://records.example/c', publisher: 'r', snippet: 'The county events calendar lists 480 public events for the campaign year.' },
  ];

  function gate(n: number, quote: string): { receipt: unknown; defects: VerdictDefect[] } {
    const defects: VerdictDefect[] = [];
    const receipt = verifyLensEvidence('sourcing', { evidence_source: n, evidence_quote: quote }, sources, 'c', (d) => defects.push(d));
    return { receipt, defects };
  }

  test('a verbatim quote from a self-reported source is discarded and logged', () => {
    const g = gate(1, 'visited 110 cities and hosted more than 500 events');
    assert.equal(g.receipt, undefined);
    assert.equal(g.defects[0]?.kind, 'quote_unverified');
    assert.match(g.defects[0]!.detail, /self-reported/);
  });

  test('...and from an interested one', () => {
    const g = gate(2, 'would be in good shape against Calloway');
    assert.equal(g.receipt, undefined);
    assert.match(g.defects[0]!.detail, /stake in the race/);
  });

  test('a quote from an unmarked source still passes', () => {
    assert.deepEqual(gate(3, 'lists 480 public events for the campaign year').receipt, {
      source_index: 2,
      quote: 'lists 480 public events for the campaign year',
    });
  });

  test('the lens sees the NOTE on a marked source, the rules in its system prompt, and the claim type', async () => {
    const fake = new FakeLlmClient(
      ['refute', 'sourcing', 'framing'].map(() => ({
        type: 'success' as const,
        data: { verdict: 'UNVERIFIABLE', reasoning: 'only the claimant\'s own words', evidence_source: 0, evidence_quote: '' },
      })),
    );
    const claim: CandidateClaim = {
      claim: 'Calloway said she visited 110 cities.',
      provisional_verdict: 'TRUE',
      source_utterance_ids: [],
      speaker_roster_id: 'spk_CAL',
      media_ts: 1,
      about_own_statement: true,
    };
    await new SonnetVerificationPanel(fake).run(claim, sources);
    const call = fake.calls[0]!;
    const user = String(call.messages[0]!.content);
    assert.match(user, /NOTE: SELF-REPORTED/);
    assert.match(user, /NOTE: INTERESTED/);
    assert.match(user, /CLAIM TYPE: this claim is about something its speaker said or promised earlier/);
    const system = call.system!.map((b) => b.text).join('\n');
    assert.match(system, /A person repeating their own claim/);
    assert.match(system, /reporting that the claim was made, not confirming it/);
    assert.match(system, /do not substitute the fast-pass verdict/);
  });

  test('no claim-type line for an ordinary claim', async () => {
    const fake = new FakeLlmClient(
      ['refute', 'sourcing', 'framing'].map(() => ({
        type: 'success' as const,
        data: { verdict: 'UNVERIFIABLE', reasoning: 'thin', evidence_source: 0, evidence_quote: '' },
      })),
    );
    await new SonnetVerificationPanel(fake).run(
      { claim: 'c', provisional_verdict: 'TRUE', source_utterance_ids: [], speaker_roster_id: null, media_ts: 1 },
      sources,
    );
    assert.doesNotMatch(String(fake.calls[0]!.messages[0]!.content), /CLAIM TYPE/);
  });
});
