import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CACHE_MINIMUM_TOKENS, estimateTokens, FakeLlmClient, HAIKU_4_5 } from '../llm/index.ts';
import type { HaikuCallOptions } from '../llm/index.ts';
import { HaikuFastPass, SYSTEM_PROMPT } from './fast-pass.ts';
import type { ClaimWindow, VerdictDefect, WindowedUtterance } from './types.ts';

// ── Fixtures ──────────────────────────────────────────────────────────────────

function windowedUtterance(
  n: number,
  speakerRosterId: string | null,
  speakerLabel: string,
  text: string,
): WindowedUtterance {
  return {
    event_id: `evt_${n}`,
    text,
    speaker_roster_id: speakerRosterId,
    speaker_label: speakerLabel,
    media_ts_start: 100 + n,
    media_ts_end: 100 + n + 1,
  };
}

/** A realistic 6-line debate window, two speakers, Alice dominant. */
function debateWindow(): ClaimWindow {
  const utterances = [
    windowedUtterance(0, 'spk_alice', 'Alice', 'Let me tell you about the economy.'),
    windowedUtterance(1, 'spk_alice', 'Alice', 'Inflation peaked at 9.1 percent in 2022.'),
    windowedUtterance(2, 'spk_bob', 'Bob', 'That is not what happened at all.'),
    windowedUtterance(3, 'spk_alice', 'Alice', 'Unemployment is at a fifty-year low.'),
    windowedUtterance(4, 'spk_alice', 'Alice', 'And we created twelve million jobs.'),
    windowedUtterance(5, 'spk_bob', 'Bob', 'Those numbers are misleading.'),
  ];
  return {
    utterances,
    dominant_roster_id: 'spk_alice',
    dominant_label: 'Alice',
    opponent_label: 'Bob',
    media_ts_start: 100,
    media_ts_end: 107,
  };
}

function noSpeakerWindow(): ClaimWindow {
  const utterances = [
    windowedUtterance(0, null, 'Unknown', 'The plan costs three trillion dollars.'),
    windowedUtterance(1, null, 'Unknown', 'That number has been disputed by economists.'),
  ];
  return {
    utterances,
    dominant_roster_id: null,
    dominant_label: 'Unknown',
    opponent_label: null,
    media_ts_start: 100,
    media_ts_end: 102,
  };
}

function defectSink(): { defects: VerdictDefect[]; onDefect: (d: VerdictDefect) => void } {
  const defects: VerdictDefect[] = [];
  return { defects, onDefect: (d) => defects.push(d) };
}

function haikuCall(fake: FakeLlmClient, index = 0): HaikuCallOptions {
  const call = fake.calls[index];
  assert.ok(call, `expected a call at index ${index}`);
  assert.equal(call.model, HAIKU_4_5);
  return call as HaikuCallOptions;
}

function flattenPromptText(call: HaikuCallOptions): string {
  const systemText = (call.system ?? []).map((b) => b.text).join('\n');
  const messageText = call.messages
    .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text).join('\n')))
    .join('\n');
  return `${systemText}\n${messageText}`;
}

// ── Realistic extraction ─────────────────────────────────────────────────────

test('extracts claims from a realistic debate window via FakeLlmClient', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [
          { claim: 'Inflation peaked at 9.1 percent in 2022.', provisional_verdict: 'TRUE', source_indices: [1] },
          {
            claim: 'Unemployment is at a fifty-year low.',
            provisional_verdict: 'SUBSTANTIALLY TRUE',
            source_indices: [3, 4],
          },
        ],
      },
    },
  ]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.equal(defects.length, 0);
  assert.equal(result.length, 2);

  assert.equal(result[0]?.claim, 'Inflation peaked at 9.1 percent in 2022.');
  assert.equal(result[0]?.provisional_verdict, 'TRUE');
  assert.deepEqual(result[0]?.source_utterance_ids, ['evt_1']);
  assert.equal(result[0]?.speaker_roster_id, 'spk_alice', 'speaker comes from the source utterances, not the model');
  assert.equal(result[0]?.media_ts, window.utterances[1]?.media_ts_start);

  assert.deepEqual(result[1]?.source_utterance_ids, ['evt_3', 'evt_4']);
  assert.equal(result[1]?.speaker_roster_id, 'spk_alice');
});

// ── Attribution: the speaker of the lines the claim came from ─────────────────

/** Alice spoke early in the window; Bob holds the floor for the last four lines,
 *  so Bob is `dominant_roster_id`. The old code credited every claim to him. */
function bobDominantWindow(): ClaimWindow {
  const utterances = [
    windowedUtterance(0, 'spk_alice', 'Alice', 'Let me start with the record.'),
    windowedUtterance(1, 'spk_alice', 'Alice', 'I cut the permit backlog from eleven months to six weeks.'),
    windowedUtterance(2, 'spk_alice', 'Alice', 'That is what leadership looks like.'),
    windowedUtterance(3, 'spk_bob', 'Bob', 'Well that is quite a story.'),
    windowedUtterance(4, 'spk_bob', 'Bob', 'And my plan is simpler than hers.'),
    windowedUtterance(5, 'spk_bob', 'Bob', 'We will fix the roads first.'),
    windowedUtterance(6, 'spk_bob', 'Bob', 'Then we fix the schools.'),
  ];
  return {
    utterances,
    dominant_roster_id: 'spk_bob',
    dominant_label: 'Bob',
    opponent_label: 'Alice',
    media_ts_start: 100,
    media_ts_end: 108,
  };
}

test('a claim from an early line is credited to that line\'s speaker, not the window\'s dominant speaker', async () => {
  const window = bobDominantWindow();
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [
          {
            claim: 'Alice cut the permit backlog from eleven months to six weeks.',
            provisional_verdict: 'UNVERIFIABLE',
            source_indices: [1],
          },
        ],
      },
    },
  ]);
  const fastPass = new HaikuFastPass({ client: fake });

  const result = await fastPass.extract(window);

  assert.equal(window.dominant_roster_id, 'spk_bob', 'precondition: the old rule would have said Bob');
  assert.equal(result.length, 1);
  assert.equal(result[0]?.speaker_roster_id, 'spk_alice');
  assert.deepEqual(result[0]?.source_utterance_ids, ['evt_1']);
  assert.equal(result[0]?.media_ts, window.utterances[1]?.media_ts_start);
});

test('missing source_indices are recovered by matching the claim\'s words against the window', async () => {
  const window = bobDominantWindow();
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [{ claim: 'Alice cut the permit backlog from eleven months to six weeks.', provisional_verdict: 'FALSE' }],
      },
    },
  ]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.equal(defects.length, 0, 'omitting indices is recoverable, not a schema defect');
  assert.deepEqual(result[0]?.source_utterance_ids, ['evt_1']);
  assert.equal(result[0]?.speaker_roster_id, 'spk_alice');
});

test('out-of-range or non-integer-in-range indices are rejected whole and recovered by text', async () => {
  const window = bobDominantWindow();
  for (const bad of [[99], [1, 99], [-1], [1.5]]) {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: {
          claims: [
            {
              claim: 'Alice cut the permit backlog from eleven months to six weeks.',
              provisional_verdict: 'FALSE',
              source_indices: bad,
            },
          ],
        },
      },
    ]);
    const { defects, onDefect } = defectSink();
    const fastPass = new HaikuFastPass({ client: fake, onDefect });
    const result = await fastPass.extract(window);

    // 1.5 is not an integer: that is a schema violation (whole response rejected).
    if (bad.some((i) => !Number.isInteger(i))) {
      assert.equal(defects[0]?.kind, 'schema_violation');
      assert.deepEqual(result, []);
      continue;
    }
    assert.deepEqual(result[0]?.source_utterance_ids, ['evt_1'], `indices ${JSON.stringify(bad)}`);
    assert.equal(result[0]?.speaker_roster_id, 'spk_alice');
  }
});

test('indices that cannot be validated and text that matches nothing leave the claim unattributed, never guessed', async () => {
  const window = bobDominantWindow();
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [{ claim: 'The harbour dredging contract was awarded without a tender.', provisional_verdict: 'UNVERIFIABLE', source_indices: [42] }],
      },
    },
  ]);
  const fastPass = new HaikuFastPass({ client: fake });

  const result = await fastPass.extract(window);

  assert.equal(result.length, 1, 'an untraceable claim is still extracted and still checked');
  assert.equal(result[0]?.speaker_roster_id, null, 'not Bob, who merely dominates the window');
  assert.deepEqual(result[0]?.source_utterance_ids, [], 'not the whole window — a later vote over it would be a guess');
  assert.equal(result[0]?.media_ts, window.media_ts_end);
});

test('sources spanning two speakers: strict majority wins, a tie is unattributed', async () => {
  const window = debateWindow(); // 0 A, 1 A, 2 B, 3 A, 4 A, 5 B
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [
          { claim: 'majority claim', provisional_verdict: 'TRUE', source_indices: [1, 2, 3] },
          { claim: 'tied claim', provisional_verdict: 'TRUE', source_indices: [1, 2] },
        ],
      },
    },
  ]);
  const fastPass = new HaikuFastPass({ client: fake });

  const result = await fastPass.extract(window);

  assert.equal(result[0]?.speaker_roster_id, 'spk_alice');
  assert.equal(result[1]?.speaker_roster_id, null);
  assert.deepEqual(result[1]?.source_utterance_ids, ['evt_1', 'evt_2'], 'sources are kept for the record even when unattributed');
});

test('a claim sourced to the moderator\'s line is the moderator\'s claim', async () => {
  const utterances = [
    windowedUtterance(0, 'spk_mod', 'Moderator', 'Senator Cole was held in contempt of court in that case.'),
    windowedUtterance(1, 'spk_cole', 'Cole', 'That case was resolved on appeal years ago.'),
  ];
  const window: ClaimWindow = {
    utterances,
    dominant_roster_id: 'spk_cole',
    dominant_label: 'Cole',
    opponent_label: null,
    media_ts_start: 100,
    media_ts_end: 102,
  };
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [{ claim: 'Senator Cole was held in contempt of court.', provisional_verdict: 'UNVERIFIABLE', source_indices: [0] }],
      },
    },
  ]);
  const fastPass = new HaikuFastPass({ client: fake });

  const result = await fastPass.extract(window);

  assert.equal(result[0]?.speaker_roster_id, 'spk_mod', 'never credited to the candidate the question was about');
});

test('the output schema requires source_indices', async () => {
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  await new HaikuFastPass({ client: fake }).extract(debateWindow());

  const schema = haikuCall(fake).outputSchema.schema as {
    properties: { claims: { items: { required: string[] } } };
  };
  assert.ok(schema.properties.claims.items.required.includes('source_indices'));
});

// ── claim_label: a short card header, with a code fallback ────────────────────

test('claim_label from the model is carried on the candidate, tidied', async () => {
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [
          {
            claim: 'Inflation peaked at 9.1 percent in 2022.',
            claim_label: ' Inflation peak in 2022. ',
            provisional_verdict: 'TRUE',
            source_indices: [1],
          },
        ],
      },
    },
  ]);
  const result = await new HaikuFastPass({ client: fake }).extract(debateWindow());
  assert.equal(result[0]?.claim_label, 'Inflation peak in 2022');
});

test('a missing or blank claim_label falls back to the claim cut at a word boundary, and is not a defect', async () => {
  const long = 'Unemployment is at a fifty-year low and we created twelve million jobs since taking office.';
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [
          { claim: long, provisional_verdict: 'TRUE', source_indices: [3] },
          { claim: 'Short claim here.', claim_label: '  ', provisional_verdict: 'TRUE', source_indices: [4] },
        ],
      },
    },
  ]);
  const { defects, onDefect } = defectSink();
  const result = await new HaikuFastPass({ client: fake, onDefect }).extract(debateWindow());

  assert.equal(defects.length, 0, 'a cosmetic field is never a reason to complain');
  assert.equal(result.length, 2, 'and never a reason to lose the claim');
  const label = result[0]!.claim_label!;
  assert.ok(label.length < long.length && label.endsWith('…'), label);
  assert.ok(long.startsWith(label.slice(0, -1)));
  assert.equal(result[1]?.claim_label, 'Short claim here.');
});

test('a claim_label that is not a string is a schema violation', async () => {
  const fake = new FakeLlmClient([
    { type: 'success', data: { claims: [{ claim: 'x claim', claim_label: 7, provisional_verdict: 'TRUE', source_indices: [1] }] } },
  ]);
  const { defects, onDefect } = defectSink();
  const result = await new HaikuFastPass({ client: fake, onDefect }).extract(debateWindow());
  assert.deepEqual(result, []);
  assert.equal(defects[0]?.kind, 'schema_violation');
});

test('the output schema asks the model for claim_label, and the prompt explains it', async () => {
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  await new HaikuFastPass({ client: fake }).extract(debateWindow());

  const items = (haikuCall(fake).outputSchema.schema as {
    properties: { claims: { items: { required: string[]; properties: Record<string, unknown> } } };
  }).properties.claims.items;
  assert.ok(items.required.includes('claim_label'));
  assert.ok('claim_label' in items.properties);
  assert.match(SYSTEM_PROMPT, /claim_label/);
});

// ── Moderator by role in the prompt's pronoun targets ─────────────────────────

test('a moderator named like a person is not given a pronoun target when the window carries roster roles', async () => {
  const window: ClaimWindow = {
    utterances: [
      windowedUtterance(0, 'spk_mod', 'Pat Lee', "Some say it's rich coming from him."),
      windowedUtterance(1, 'spk_alice', 'Alice', 'I disagree.'),
    ],
    dominant_roster_id: 'spk_mod',
    dominant_label: 'Pat Lee',
    opponent_label: 'Alice',
    media_ts_start: 100,
    media_ts_end: 102,
  };

  const without = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  await new HaikuFastPass({ client: without }).extract(window);
  assert.match(flattenPromptText(haikuCall(without)), /rich coming from Alice/, 'label heuristic: Pat Lee is treated as a speaker');

  const withRoles = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  await new HaikuFastPass({ client: withRoles }).extract({ ...window, moderator_roster_ids: ['spk_mod'] });
  const text = flattenPromptText(haikuCall(withRoles));
  assert.match(text, /rich coming from him/, 'by role: the moderator line is left alone');
  assert.doesNotMatch(text, /rich coming from Alice/);
});

// ── Empty result is normal, not a defect (§6) ────────────────────────────────

test('an empty claims array is a normal result, not a logged defect', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.deepEqual(result, []);
  assert.equal(defects.length, 0, 'returning no claims must never log a defect');
});

// ── Malformed response is a logged defect and emits nothing (§3.2, acceptance 2) ──

test('a malformed response (missing required field) is a logged defect and emits nothing', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([
    // missing provisional_verdict entirely — a schema violation the well-formedness
    // check must catch even though structured outputs are supposed to prevent it.
    { type: 'success', data: { claims: [{ claim: 'some claim' }] } },
  ]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.deepEqual(result, [], 'a malformed response must never silently produce an empty-looking success');
  assert.equal(defects.length, 1);
  assert.equal(defects[0]?.kind, 'schema_violation');
});

test('a malformed response (invalid verdict value) is a logged defect', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([
    { type: 'success', data: { claims: [{ claim: 'x', provisional_verdict: 'PROBABLY TRUE' }] } },
  ]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.deepEqual(result, []);
  assert.equal(defects.length, 1);
  assert.equal(defects[0]?.kind, 'schema_violation');
});

test('a malformed response (top-level shape wrong) is a logged defect', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: { notClaims: [] } }]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.deepEqual(result, []);
  assert.equal(defects.length, 1);
  assert.equal(defects[0]?.kind, 'schema_violation');
});

test('a malformed response (not an object at all) is a logged defect', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: 'not even json' }]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.deepEqual(result, []);
  assert.equal(defects.length, 1);
  assert.equal(defects[0]?.kind, 'schema_violation');
});

// ── Model call failure is a distinct defect kind ─────────────────────────────

test('a failed model call is logged as fast_pass_error, not schema_violation', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'error', error: new Error('rate limited') }]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.deepEqual(result, []);
  assert.equal(defects.length, 1);
  assert.equal(defects[0]?.kind, 'fast_pass_error');
});

test('onDefect defaults to a no-op when not supplied — a failure still returns empty, not a throw', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'error', error: new Error('boom') }]);
  const fastPass = new HaikuFastPass({ client: fake });

  const result = await fastPass.extract(window);
  assert.deepEqual(result, []);
});

// ── UNVERIFIABLE is NOT dropped here (verifiability is retrieval's call) ─────

test('a provisional UNVERIFIABLE claim is still returned, so it reaches retrieval', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([
    {
      type: 'success',
      data: {
        claims: [
          { claim: 'A checkable claim.', provisional_verdict: 'TRUE', source_indices: [1] },
          { claim: 'A local claim the model has never heard of.', provisional_verdict: 'UNVERIFIABLE', source_indices: [2] },
        ],
      },
    },
  ]);
  const { defects, onDefect } = defectSink();
  const fastPass = new HaikuFastPass({ client: fake, onDefect });

  const result = await fastPass.extract(window);

  assert.equal(result.length, 2);
  assert.equal(result[1]?.provisional_verdict, 'UNVERIFIABLE');
  assert.equal(result[1]?.speaker_roster_id, 'spk_bob');
  assert.equal(defects.length, 0);
});

test('a window whose only claims are provisional UNVERIFIABLE yields them all', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([
    { type: 'success', data: { claims: [{ claim: 'x', provisional_verdict: 'UNVERIFIABLE', source_indices: [3] }] } },
  ]);
  const fastPass = new HaikuFastPass({ client: fake });

  const result = await fastPass.extract(window);

  assert.equal(result.length, 1);
});

test('the prompt tells the model not to drop a claim it cannot assess', () => {
  assert.match(SYSTEM_PROMPT, /never leave a\s+check-worthy claim out because you could not rate it/i);
  assert.match(SYSTEM_PROMPT, /still sent\s+to retrieval/i);
  assert.doesNotMatch(SYSTEM_PROMPT, /do not extract[^.]*cannot (assess|verify)/i);
});

// ── Pronouns are resolved relative to each line's own speaker ────────────────

test('a line spoken by the opponent is not rewritten to name the opponent', async () => {
  const utterances = [
    windowedUtterance(0, 'spk_alice', 'Alice', 'Coming from someone who was convicted last year, that is rich.'),
    windowedUtterance(1, 'spk_bob', 'Bob', 'Coming from someone who was convicted last year, that is rich.'),
    windowedUtterance(2, 'spk_alice', 'Alice', 'The budget grew by four percent.'),
    windowedUtterance(3, 'spk_alice', 'Alice', 'That is a fact.'),
  ];
  const window: ClaimWindow = {
    utterances,
    dominant_roster_id: 'spk_alice',
    dominant_label: 'Alice',
    opponent_label: 'Bob',
    media_ts_start: 100,
    media_ts_end: 104,
  };
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  await new HaikuFastPass({ client: fake }).extract(window);

  const message = flattenPromptText(haikuCall(fake));
  assert.match(message, /\[0\] \[Alice\] coming from Bob who was convicted/i, "Alice's line names Bob");
  assert.match(message, /\[1\] \[Bob\] coming from Alice who was convicted/i, "Bob's line names Alice, not Bob");
});

test('a moderator\'s line is left alone by pronoun resolution', async () => {
  const utterances = [
    windowedUtterance(0, 'spk_mod', 'Moderator', 'Coming from someone who was convicted, how do you respond?'),
    windowedUtterance(1, 'spk_alice', 'Alice', 'I respond by pointing to the record.'),
  ];
  const window: ClaimWindow = {
    utterances,
    dominant_roster_id: 'spk_alice',
    dominant_label: 'Alice',
    opponent_label: 'Bob',
    media_ts_start: 100,
    media_ts_end: 102,
  };
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  await new HaikuFastPass({ client: fake }).extract(window);

  assert.match(flattenPromptText(haikuCall(fake)), /\[0\] \[Moderator\] Coming from someone who was convicted/);
});

// ── The model is never asked to infer a speaker (§3.6) ───────────────────────

test('the prompt never instructs the model to infer, guess, or identify who is speaking', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  const fastPass = new HaikuFastPass({ client: fake });

  await fastPass.extract(window);

  const call = haikuCall(fake);
  const prompt = flattenPromptText(call);

  // The deleted speaker-legend scaffolding told the model to use first-person
  // language and policy content to attribute a claim to a participant. None
  // of that vocabulary should exist anywhere in the prompt.
  assert.doesNotMatch(prompt, /first-person/i);
  assert.doesNotMatch(prompt, /polic(y|ies) (position|content)/i);
  assert.doesNotMatch(prompt, /identify (the )?speaker/i);
  assert.doesNotMatch(prompt, /which participant/i);
  assert.doesNotMatch(prompt, /infer (who|which)/i);

  // It's fine — required, even — for the prompt to STATE the speaker as a
  // fact. That is not the same as asking the model to work it out.
  assert.match(prompt, /Current speaker: Alice\. Opponent: Bob\./);
});

test('the candidate-claim schema has no speaker field for the model to fill in', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  const fastPass = new HaikuFastPass({ client: fake });

  await fastPass.extract(window);

  const call = haikuCall(fake);
  const itemSchema = (
    call.outputSchema.schema as {
      properties: { claims: { items: { properties: Record<string, unknown> } } };
    }
  ).properties.claims.items.properties;

  assert.ok('claim' in itemSchema);
  assert.ok('provisional_verdict' in itemSchema);
  assert.ok(!('speaker' in itemSchema), 'the model is never asked for a speaker');
  assert.ok(!('speaker_roster_id' in itemSchema));
});

test('no "Current speaker" line is emitted when the window has no bound dominant speaker', async () => {
  const window = noSpeakerWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  const fastPass = new HaikuFastPass({ client: fake });

  await fastPass.extract(window);

  const prompt = flattenPromptText(haikuCall(fake));
  assert.doesNotMatch(prompt, /Current speaker/);
});

// ── Model conventions (CLAUDE.md / PRD §7) ───────────────────────────────────

test('calls Haiku 4.5 with temperature 0 and a json_schema structured output', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  const fastPass = new HaikuFastPass({ client: fake });

  await fastPass.extract(window);

  const call = haikuCall(fake);
  assert.equal(call.model, HAIKU_4_5);
  assert.equal(call.temperature, 0);
  assert.ok(call.outputSchema.schema);
});

test('the system prompt is marked cacheable', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  const fastPass = new HaikuFastPass({ client: fake });

  await fastPass.extract(window);

  const call = haikuCall(fake);
  assert.ok(call.system?.some((b) => b.cacheable === true), 'system prompt should be marked cacheable');
});

// ── Prompt-cache floor (adversarial-review finding) ──────────────────────────
//
// Measured at ~398 estimated tokens against Haiku 4.5's 4096-token cache
// floor before this fix — nowhere near the minimum, on the highest-frequency
// model call in the system. This asserts the grown prompt (worked examples,
// check-worthiness criteria, negative examples, claim-boundary guidance —
// see fast-pass.ts's SYSTEM_PROMPT) stays above the floor so a future trim
// can't silently drop it back under, the same way the original prompt was
// under it without anyone noticing. estimateTokens is a chars/4 heuristic
// (client.ts), not a real tokenizer — the true count still needs confirming
// against a live call's usage.cache_read_input_tokens.
test('the fast-pass system prompt clears the Haiku 4.5 cache floor (CACHE_MINIMUM_TOKENS)', () => {
  const estimated = estimateTokens(SYSTEM_PROMPT);
  const floor = CACHE_MINIMUM_TOKENS[HAIKU_4_5];
  // estimateTokens under-counts (MVP.md: 6-106% low), so clearing the floor on the
  // estimate means the true count clears it too; the 10% margin keeps a future
  // trim from landing just above it.
  assert.ok(
    estimated >= floor * 1.1,
    `SYSTEM_PROMPT is ~${estimated} estimated tokens, at or below the ${floor}-token Haiku 4.5 cache ` +
      'floor — it will not cache. Grow it with genuine extraction-quality content (more worked ' +
      'examples, more negative examples), not padding, to clear the floor again.',
  );
});

test('maxRetries is raised above the SDK default for a live-path call', async () => {
  const window = debateWindow();
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  const fastPass = new HaikuFastPass({ client: fake });

  await fastPass.extract(window);

  const call = haikuCall(fake);
  assert.ok((call.maxRetries ?? 0) > 2, 'CLAUDE.md: raise retries for live-path calls');
});

// ── Deletion verification (acceptance 9 & 10, scoped to this track's owned files) ──

test('deletions: fast-pass.ts and pronouns.ts carry no lexical or inversion symbols', () => {
  for (const file of ['fast-pass.ts', 'pronouns.ts']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const symbol of [
      'HEDGING_WORDS',
      'CERTAINTY_WORDS',
      'FILLER_WORDS',
      'EMOTIONAL_WORDS',
      'EXCLUSIVE_WORDS',
      'FP_SINGULAR',
      'extractLexical',
      'buildLexicalSummary',
      'isInversion',
      'not harris',
      'not trump',
    ]) {
      assert.ok(!src.toLowerCase().includes(symbol.toLowerCase()), `${file} must not contain "${symbol}"`);
    }
  }
});
