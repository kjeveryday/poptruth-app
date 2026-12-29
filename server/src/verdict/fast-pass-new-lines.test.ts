// ── Fast pass: new lines only, real claims only, one name per person ──────────
//
// Regression tests shaped like the findings of the first real run (a televised debate,
// 2026-10-13): moderator housekeeping extracted as claims, and the same assertion
// re-extracted from consecutive windows under three different names for the speaker.
// Every name and line below is FICTIONAL.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  CACHE_MINIMUM_TOKENS,
  estimateTokens,
  HAIKU_4_5,
  FakeLlmClient,
  type LlmCallOptions,
  type LlmClient,
  type StructuredCompleteResult,
} from '../llm/index.ts';
import type { RosterEntry } from '../core/envelope.ts';
import { CONTEXT_HEADER, HaikuFastPass, NEW_HEADER, SYSTEM_PROMPT, buildUserMessage } from './fast-pass.ts';
import { canonicalizeRosterNames, nameGenericSpeaker, normalizeClaimNaming } from './claim-naming.ts';
import { ClaimWindowAssembler, type IncomingUtterance } from './window.ts';
import type { ClaimWindow, WindowedUtterance } from './types.ts';

const ROSTER: RosterEntry[] = [
  { id: 'spk_mod', name: 'Moderator', role: 'moderator', bound_diarization_id: null },
  { id: 'spk_okafor', name: 'Okafor', full_name: 'Dana Okafor', role: 'participant', bound_diarization_id: null },
  { id: 'spk_lindqvist', name: 'Lindqvist', full_name: 'Erik Lindqvist', role: 'participant', bound_diarization_id: null },
];

const labelOf = new Map(ROSTER.map((r) => [r.id, r.name]));

function w(n: number, rosterId: string | null, text: string): WindowedUtterance {
  return {
    event_id: `evt_${n}`,
    text,
    speaker_roster_id: rosterId,
    speaker_label: rosterId === null ? 'Unknown' : (labelOf.get(rosterId) ?? 'Unknown'),
    media_ts_start: 100 + n,
    media_ts_end: 101 + n,
  };
}

function windowOf(utterances: WindowedUtterance[], newFrom?: number): ClaimWindow {
  const last = utterances[utterances.length - 1]!;
  return {
    utterances,
    ...(newFrom !== undefined ? { new_from: newFrom } : {}),
    dominant_roster_id: last.speaker_roster_id,
    dominant_label: last.speaker_label,
    opponent_label: null,
    media_ts_start: utterances[0]!.media_ts_start,
    media_ts_end: last.media_ts_end,
  };
}

function onlyCall(fake: FakeLlmClient): LlmCallOptions {
  assert.equal(fake.callCount, 1);
  return fake.calls[0]!;
}

function userMessage(call: LlmCallOptions): string {
  const content = call.messages[0]!.content;
  return typeof content === 'string' ? content : content.map((b) => b.text).join('\n');
}

// ── The message tells the model which lines are new ──────────────────────────

describe('the user message', () => {
  const lines = [
    w(0, 'spk_mod', 'Candidates get ninety seconds per answer.'),
    w(1, 'spk_okafor', 'Thank you. I want to talk about the harbor.'),
    w(2, 'spk_okafor', 'We opened four new clinics in my first two years.'),
    w(3, 'spk_lindqvist', 'I was a firefighter for nineteen years.'),
  ];

  test('splits earlier CONTEXT from NEW lines, with one continuous numbering', () => {
    const message = buildUserMessage(windowOf(lines, 2));
    const contextAt = message.indexOf(CONTEXT_HEADER);
    const newAt = message.indexOf(NEW_HEADER);
    assert.ok(contextAt >= 0 && newAt > contextAt, 'context section comes first, then the new section');

    const context = message.slice(contextAt, newAt);
    const fresh = message.slice(newAt);
    assert.match(context, /\[0\] \[Moderator\] Candidates get ninety seconds/);
    assert.match(context, /\[1\] \[Okafor\] Thank you/);
    assert.doesNotMatch(context, /\[2\]/);
    assert.match(fresh, /\[2\] \[Okafor\] We opened four new clinics/);
    assert.match(fresh, /\[3\] \[Lindqvist\] I was a firefighter/);
    assert.doesNotMatch(fresh, /\[0\]|\[1\]/);
  });

  test('says so in words: context is for resolving references only, never for extraction', () => {
    const message = buildUserMessage(windowOf(lines, 2));
    assert.match(message, /for resolving references only; NEVER extract from these lines/);
    assert.match(message, /extract claims ONLY from these/);
  });

  test('a window with no earlier context has only the new section', () => {
    for (const window of [windowOf(lines, 0), windowOf(lines)]) {
      const message = buildUserMessage(window);
      assert.doesNotMatch(message, /Earlier context/);
      assert.match(message, /New lines/);
      assert.match(message, /\[0\] \[Moderator\]/);
      assert.match(message, /\[3\] \[Lindqvist\]/);
    }
  });

  test('a nonsense new_from is treated as "everything is new" rather than hiding lines', () => {
    for (const bad of [-1, 4, 99, 1.5]) {
      const message = buildUserMessage(windowOf(lines, bad));
      assert.doesNotMatch(message, /Earlier context/);
    }
  });

  test('the speaker is still stated as a fact, and the roster label is what names each line', () => {
    const message = buildUserMessage(windowOf(lines, 2));
    assert.match(message, /Current speaker: Lindqvist\./);
  });
});

// ── The prompt says what NOT to extract ──────────────────────────────────────

describe('the system prompt', () => {
  test('explains new lines versus context, and that a context-only claim is never extracted', () => {
    assert.match(SYSTEM_PROMPT, /# New lines versus earlier context/);
    assert.match(SYSTEM_PROMPT, /Extract claims\s+ONLY from the new lines/);
    assert.match(SYSTEM_PROMPT, /source_indices must contain only\s+numbers of new lines/);
  });

  test('names each kind of non-claim from the first run, with examples', () => {
    assert.match(SYSTEM_PROMPT, /# Event logistics and housekeeping — never check-worthy/);
    assert.match(SYSTEM_PROMPT, /RULES AND FORMAT/);
    assert.match(SYSTEM_PROMPT, /SCHEDULE AND WHERE TO WATCH/);
    assert.match(SYSTEM_PROMPT, /AUDIENCE INSTRUCTIONS/);
    assert.match(SYSTEM_PROMPT, /STAGE-SETTING AND STAKES FRAMING/);
    assert.match(SYSTEM_PROMPT, /MODERATOR\\?'S HOUSEKEEPING/i);
    assert.match(SYSTEM_PROMPT, /QUESTIONS of any kind/);
    assert.match(SYSTEM_PROMPT, /STATEMENTS OF INTENT, MOTIVE AND OPINION/);
    assert.match(SYSTEM_PROMPT, /GREETINGS, THANKS AND INTRODUCTIONS/);
    // The two lines the first run actually extracted, in fictional dress.
    assert.match(SYSTEM_PROMPT, /one-minute opening statement and\s+ninety seconds/);
    assert.match(SYSTEM_PROMPT, /This debate runs an hour/);
  });

  test('has worked examples for the two-part form, including a logistics-only window that returns nothing', () => {
    assert.match(SYSTEM_PROMPT, /Example 10 — earlier context and new lines/);
    assert.match(SYSTEM_PROMPT, /Example 11 — an opening window of event logistics/);
    assert.ok(SYSTEM_PROMPT.includes(CONTEXT_HEADER) && SYSTEM_PROMPT.includes(NEW_HEADER), 'examples use the real headers');
  });

  test('names people by their label and never as "the speaker"', () => {
    assert.match(SYSTEM_PROMPT, /# Naming people in a claim/);
    assert.match(SYSTEM_PROMPT, /EXACTLY as the label on their line/);
    assert.match(SYSTEM_PROMPT, /not "the speaker/);
    assert.doesNotMatch(SYSTEM_PROMPT, /"the speaker balanced budgets/);
  });

  test('keeps the claim_label section and the attribution rule intact', () => {
    assert.match(SYSTEM_PROMPT, /# Claim labels — a short name for each claim/);
    assert.match(SYSTEM_PROMPT, /# Speaker attribution — a given fact, never a question/);
    assert.match(SYSTEM_PROMPT, /never output a speaker in your response at all/);
    const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
    return new HaikuFastPass({ client: fake }).extract(windowOf([w(0, 'spk_mod', 'x y'), w(1, 'spk_okafor', 'z')])).then(() => {
      const schema = (onlyCall(fake).outputSchema.schema as { properties: { claims: { items: { required: string[] } } } }).properties.claims.items;
      assert.ok(schema.required.includes('claim_label'));
      assert.ok(!schema.required.includes('speaker'));
    });
  });

  test('stays above the Haiku 4.5 cache minimum with margin (estimate; confirm with cache_read_input_tokens)', () => {
    const estimated = estimateTokens(SYSTEM_PROMPT);
    assert.ok(estimated >= CACHE_MINIMUM_TOKENS[HAIKU_4_5] * 1.3, `~${estimated} estimated tokens`);
  });
});

// ── Context-only claims are dropped in code ──────────────────────────────────

describe('HaikuFastPass with new_from', () => {
  const window = windowOf(
    [
      w(0, 'spk_okafor', 'I rebuilt the harbor dredging program and cut the backlog from eleven months to six weeks.'),
      w(1, 'spk_lindqvist', 'That is quite a story.'),
      w(2, 'spk_okafor', 'We also opened four new clinics across the county last year.'),
      w(3, 'spk_lindqvist', 'My plan funds twelve new bridges.'),
    ],
    2,
  );

  test('a claim whose only source lines are context is dropped and counted; a new-line claim survives', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: {
          claims: [
            { claim: 'Okafor cut the harbor dredging backlog from eleven months to six weeks', provisional_verdict: 'UNVERIFIABLE', source_indices: [0], claim_label: 'Dredging backlog' },
            { claim: 'Okafor opened four new clinics across the county last year', provisional_verdict: 'UNVERIFIABLE', source_indices: [2], claim_label: 'New county clinics' },
          ],
        },
      },
    ]);
    const fastPass = new HaikuFastPass({ client: fake, roster: ROSTER });

    const claims = await fastPass.extract(window);

    assert.deepEqual(claims.map((c) => c.claim), ['Okafor opened four new clinics across the county last year']);
    assert.deepEqual(claims[0]?.source_utterance_ids, ['evt_2']);
    assert.equal(claims[0]?.speaker_roster_id, 'spk_okafor');
    assert.deepEqual(fastPass.stats, { extracted: 2, context_only_dropped: 1, conditional_dropped: 0 });
  });

  test('a claim citing a context line AND a new line keeps only the new line as its source', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: {
          claims: [{ claim: 'Okafor opened four new clinics', provisional_verdict: 'UNVERIFIABLE', source_indices: [0, 2] }],
        },
      },
    ]);
    const [claim] = await new HaikuFastPass({ client: fake }).extract(window);
    assert.deepEqual(claim?.source_utterance_ids, ['evt_2']);
    assert.equal(claim?.media_ts, window.utterances[2]?.media_ts_start);
  });

  test('a claim with unusable indices is traced by its words; a match in context is dropped', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: {
          claims: [
            { claim: 'Okafor rebuilt the harbor dredging program and cut the backlog from eleven months to six weeks', provisional_verdict: 'UNVERIFIABLE', source_indices: [42] },
            { claim: 'Lindqvist plan funds twelve new bridges', provisional_verdict: 'UNVERIFIABLE', source_indices: [42] },
          ],
        },
      },
    ]);
    const fastPass = new HaikuFastPass({ client: fake });
    const claims = await fastPass.extract(window);
    assert.deepEqual(claims.map((c) => c.source_utterance_ids), [['evt_3']]);
    assert.equal(fastPass.stats.context_only_dropped, 1);
  });
});

// ── Finding 4: the same claim re-extracted from consecutive windows ──────────

/**
 * A model that behaves like the first run's did: it extracts every checkable-looking line it is
 * shown, whichever part of the message the line is in. The code, not the model's good manners,
 * must keep each assertion to one extraction.
 */
class OverEagerModel implements LlmClient {
  rawClaims = 0;
  readonly #isCheckable: (text: string) => boolean;
  constructor(isCheckable: (text: string) => boolean) {
    this.#isCheckable = isCheckable;
  }

  async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
    const content = options.messages[0]!.content;
    const text = typeof content === 'string' ? content : content.map((b) => b.text).join('\n');
    const claims = [...text.matchAll(/^\[(\d+)\] \[([^\]]+)\] (.*)$/gm)]
      .filter((m) => this.#isCheckable(m[3]!))
      .map((m) => ({
        claim: `The speaker said: ${m[3]}`,
        claim_label: 'Some claim',
        provisional_verdict: 'UNVERIFIABLE',
        source_indices: [Number(m[1])],
      }));
    this.rawClaims += claims.length;
    return { data: { claims } as T, usage: { input_tokens: 0, output_tokens: 0 }, model: options.model, stopReason: 'end_turn' };
  }
}

describe('finding 4: re-extraction from the rolling window', () => {
  const stream: Array<[string | null, string]> = [
    ['spk_mod', 'Welcome to the Harbor City mayoral forum.'],
    ['spk_mod', 'Candidates get ninety seconds per answer and one minute for rebuttals.'],
    ['spk_mod', 'This forum runs an hour and the second half streams only on the city app.'],
    ['spk_mod', 'Councilwoman Okafor, you have the first opening statement.'],
    ['spk_okafor', 'I rebuilt the harbor dredging program and cut the backlog from eleven months to six weeks.'],
    ['spk_okafor', 'I am running because this city deserves better.'],
    ['spk_okafor', 'We opened four new clinics in my first two years.'],
    ['spk_okafor', 'Mr. Lindqvist voted against the transit levy twice.'],
    ['spk_lindqvist', 'That is not true.'],
    ['spk_lindqvist', 'I was a firefighter for nineteen years.'],
    ['spk_lindqvist', 'My plan will create ten thousand jobs.'],
    ['spk_lindqvist', 'What is the council doing about housing costs?'],
  ];

  async function replay(model: LlmClient): Promise<{ texts: string[]; windows: ClaimWindow[] }> {
    const windows: ClaimWindow[] = [];
    const assembler = new ClaimWindowAssembler({ onWindow: (win) => windows.push(win), moderatorIds: ['spk_mod'] });
    stream.forEach(([rosterId, text], i) => {
      const u: IncomingUtterance = {
        event_id: `evt_${i}`,
        text,
        speaker_roster_id: rosterId,
        speaker_label: rosterId === null ? 'Unknown' : (labelOf.get(rosterId) ?? 'Unknown'),
        media_ts_start: i * 5,
        media_ts_end: i * 5 + 4,
        suppressed: false,
      };
      assembler.push(u);
    });
    assembler.flush();
    const fastPass = new HaikuFastPass({ client: model, roster: ROSTER });
    const texts: string[] = [];
    for (const win of windows) {
      for (const c of await fastPass.extract(win)) texts.push(...c.source_utterance_ids);
    }
    return { texts, windows };
  }

  test('even a model that extracts everything it sees yields each source line at most once across windows', async () => {
    const model = new OverEagerModel((t) => /rebuilt|opened four|voted against|firefighter|ten thousand|ninety seconds|runs an hour/.test(t));
    const { texts, windows } = await replay(model);

    assert.ok(windows.length >= 3);
    assert.ok(model.rawClaims > texts.length, `the model re-extracted (${model.rawClaims} raw) and the code dropped the repeats (${texts.length} kept)`);
    assert.equal(new Set(texts).size, texts.length, `a line was extracted twice: ${texts.join(', ')}`);
  });

  test('the same replay under the OLD contract (everything new) shows the problem this fixes', async () => {
    const model = new OverEagerModel((t) => /rebuilt|opened four|voted against|firefighter/.test(t));
    const windows: ClaimWindow[] = [];
    const assembler = new ClaimWindowAssembler({ onWindow: (win) => windows.push({ ...win, new_from: 0 }) });
    stream.forEach(([rosterId, text], i) =>
      assembler.push({
        event_id: `evt_${i}`,
        text,
        speaker_roster_id: rosterId,
        speaker_label: rosterId === null ? 'Unknown' : (labelOf.get(rosterId) ?? 'Unknown'),
        media_ts_start: i * 5,
        media_ts_end: i * 5 + 4,
        suppressed: false,
      }),
    );
    assembler.flush();
    const fastPass = new HaikuFastPass({ client: model });
    const ids: string[] = [];
    for (const win of windows) for (const c of await fastPass.extract(win)) ids.push(...c.source_utterance_ids);
    assert.ok(new Set(ids).size < ids.length, 'with every line presented as new, lines are extracted repeatedly');
  });
});

// ── Finding 4b: one assertion, one wording of the speaker ────────────────────

describe('claim naming', () => {
  test('"the speaker" becomes the attributed speaker\'s roster label', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: {
          claims: [
            { claim: 'The speaker rebuilt the harbor dredging program', provisional_verdict: 'UNVERIFIABLE', source_indices: [0] },
            { claim: 'Doctor Dana Okafor opened four new clinics', provisional_verdict: 'UNVERIFIABLE', source_indices: [1] },
            { claim: 'Okafor cut the backlog', provisional_verdict: 'UNVERIFIABLE', source_indices: [2] },
          ],
        },
      },
    ]);
    const claims = await new HaikuFastPass({ client: fake, roster: ROSTER }).extract(
      windowOf([
        w(0, 'spk_okafor', 'I rebuilt the harbor dredging program.'),
        w(1, 'spk_okafor', 'I opened four new clinics.'),
        w(2, 'spk_okafor', 'I cut the backlog.'),
      ]),
    );
    assert.deepEqual(claims.map((c) => c.claim), [
      'Okafor rebuilt the harbor dredging program',
      'Okafor opened four new clinics',
      'Okafor cut the backlog',
    ]);
  });

  test('the three variants from the first run collapse to one wording', () => {
    const variants = [
      "Al-Noor rebuilt the health department",
      "The speaker rebuilt the health department",
      "Doctor Tariq Al-Noor rebuilt the health department",
    ];
    const roster: RosterEntry[] = [
      { id: 'spk_x', name: 'Al-Noor', full_name: 'Tariq Al-Noor', role: 'participant', bound_diarization_id: null },
    ];
    const normalised = variants.map((v) => normalizeClaimNaming(v, 'Al-Noor', roster));
    assert.deepEqual(new Set(normalised), new Set(['Al-Noor rebuilt the health department']));
  });

  test('an unattributed claim keeps its text: nobody is guessed', async () => {
    const fake = new FakeLlmClient([
      { type: 'success', data: { claims: [{ claim: 'The speaker balanced budgets for eight years', provisional_verdict: 'UNVERIFIABLE', source_indices: [0] }] } },
    ]);
    const [claim] = await new HaikuFastPass({ client: fake, roster: ROSTER }).extract(
      windowOf([w(0, null, 'I balanced budgets for eight years.'), w(1, 'spk_lindqvist', 'Hmm.')]),
    );
    assert.equal(claim?.speaker_roster_id, null);
    assert.equal(claim?.claim, 'The speaker balanced budgets for eight years');
  });

  test('nameGenericSpeaker: generic phrases, possessives, case; never Unknown or Moderator', () => {
    assert.equal(nameGenericSpeaker("The speaker's record on transit", 'Okafor'), "Okafor's record on transit");
    assert.equal(nameGenericSpeaker('this candidate voted no and THE CANDIDATE explained', 'Okafor'), 'Okafor voted no and Okafor explained');
    assert.equal(nameGenericSpeaker('The speaker voted no', 'Unknown'), 'The speaker voted no');
    assert.equal(nameGenericSpeaker('The speaker voted no', 'Moderator'), 'The speaker voted no');
    assert.equal(nameGenericSpeaker('The speaker voted no', null), 'The speaker voted no');
  });

  test('canonicalizeRosterNames: full name, titles, the surname alone; other people and the word "moderator" untouched', () => {
    const roster: RosterEntry[] = ROSTER;
    assert.equal(canonicalizeRosterNames('Dana Okafor and Dr. Erik Lindqvist agreed', roster), 'Okafor and Lindqvist agreed');
    assert.equal(canonicalizeRosterNames('Councilwoman Okafor won; Senator Erik Lindqvist lost', roster), 'Councilwoman Okafor won; Lindqvist lost');
    assert.equal(canonicalizeRosterNames('Governor Pell backed the moderator\'s rule', roster), "Governor Pell backed the moderator's rule");
    assert.equal(canonicalizeRosterNames("Okafor's plan", roster), "Okafor's plan");
    assert.equal(canonicalizeRosterNames('Okaforville is unrelated', roster), 'Okaforville is unrelated');
  });
});
