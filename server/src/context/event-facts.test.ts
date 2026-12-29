// ── Context track: no facts about the event itself, no source about another event ──
//
// Shaped like the fifth real run (2026-10-13): a history bubble aired "The debate was moderated by
// <reporter> of <station A> and anchor <name>", taken from a real article about an EARLIER debate
// between the same two candidates; the bubble's subject was the event (`subject_roster_id: null`).
// Every name below is FICTIONAL.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, SourceRef, UtterancePayload } from '../core/envelope.ts';
import { estimateTokens, FakeLlmClient, CACHE_MINIMUM_TOKENS, SONNET_5 } from '../llm/index.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import type { Retriever, RetrievalResult } from '../verdict/types.ts';
import { attachContextTrack } from './attach.ts';
import { cannotBeAboutThisEvent, describesThisEvent, isAboutTheEvent, isEventMetaTopic, resolvePublished } from './event-facts.ts';
import { pickBubble, SELECTION_SYSTEM_PROMPT } from './selection.ts';
import type { BubbleSelector, CandidateFact, ContextDefect, SelectionInput, SelectionResult } from './types.ts';

const NOW = Date.parse('2026-10-13T20:00:00Z');
const EVENT_DATE = '2026-10-13';

const oldDebateSource: SourceRef = {
  url: 'https://station-a.example/video-clips/watch-live-senate-primary-debate/',
  publisher: 'station-a.example',
  title: 'Watch live: Alder and Birch face off in the Senate primary debate',
  published: '98 days ago',
  snippet: '# Watch live: Senate primary debate The debate will be moderated by political reporter Sam Reed and anchor Jo Park...',
};

const scripted = (r: SelectionResult): BubbleSelector => ({ select: async () => r });

function input(candidates: CandidateFact[], entities: string[] = []): SelectionInput {
  return { topic: 'Senate debate introduction and format', entities, candidates, already_aired: [] };
}

const defectsOf = () => {
  const out: ContextDefect[] = [];
  return { out, sink: (d: ContextDefect) => out.push(d) };
};

describe('what counts as the event itself', () => {
  test('topics that are the event\'s own housekeeping', () => {
    assert.equal(isEventMetaTopic('Democratic senate debate introduction and format'), true);
    assert.equal(isEventMetaTopic('Senate debate introduction and opening statements'), true);
    assert.equal(isEventMetaTopic('debate moderators and rules'), true);
    assert.equal(isEventMetaTopic('county transit funding'), false);
    assert.equal(isEventMetaTopic('the debate over school funding'), false);
  });

  test('copy that states a fact about the event', () => {
    assert.equal(isAboutTheEvent('Debate moderators named. The debate was moderated by Sam Reed and Jo Park.'), true);
    assert.equal(isAboutTheEvent('This is the second debate between the candidates'), true);
    assert.equal(isAboutTheEvent('The forum is hosted by the county league and airs on channel 8'), true);
    assert.equal(isAboutTheEvent('County restored Route 12 service in 2021. The board voted 7-2.'), false);
    assert.equal(isAboutTheEvent('Reyes voted against the 2022 dredging appropriation'), false);
  });

  test('copy that speaks of the event as if it were this one', () => {
    assert.equal(describesThisEvent('The debate was held in the station\'s studio'), true);
    assert.equal(describesThisEvent('This Senate debate began at 8 p.m.'), true);
    assert.equal(describesThisEvent('A 2016 debate between two other candidates'), false);
    assert.equal(describesThisEvent('Route 12 service was restored in 2021'), false);
  });

  test('publication dates: absolute, relative, unreadable', () => {
    assert.equal(resolvePublished('98 days ago', NOW), NOW - 98 * 86_400_000);
    assert.equal(resolvePublished('a month ago', NOW), NOW - 30 * 86_400_000);
    assert.equal(resolvePublished('2026-10-11', NOW), Date.parse('2026-10-11'));
    assert.equal(resolvePublished('Oct 11, 2026', NOW) !== null, true);
    assert.equal(resolvePublished('sometime', NOW), null);
    assert.equal(resolvePublished(undefined, NOW), null);
  });

  test('a source dated before the event, or undated, or with no event date, cannot be about this event', () => {
    assert.equal(cannotBeAboutThisEvent('98 days ago', EVENT_DATE, NOW), true);
    assert.equal(cannotBeAboutThisEvent(undefined, EVENT_DATE, NOW), true);
    assert.equal(cannotBeAboutThisEvent('1 days ago', undefined, NOW), true);
    assert.equal(cannotBeAboutThisEvent('0 days ago', EVENT_DATE, NOW), false);
    assert.equal(cannotBeAboutThisEvent('2026-10-14', EVENT_DATE, NOW), false);
  });
});

describe('pickBubble: the fifth-run bubble would not air', () => {
  const moderatorCopy: SelectionResult = {
    emit: true,
    kind: 'topic_context',
    headline: 'Debate moderators named',
    detail: 'The debate was moderated by political reporter Sam Reed and anchor Jo Park.',
    source_index: 0,
    evidence_quote: 'The debate will be moderated by political reporter Sam Reed and anchor Jo Park',
    relevance: 0.6,
  };
  const candidate: CandidateFact = { headline: oldDebateSource.title!, detail: oldDebateSource.snippet!, source: oldDebateSource };

  test('baseline: the copy IS faithful to the snippet (the support check alone lets it through)', async () => {
    // Without the event rules this is exactly what aired. The copy matches its source; the source is
    // about a different debate.
    const { sink } = defectsOf();
    const noEventRules = { ...moderatorCopy, headline: 'Station moderators', detail: 'Political reporter Sam Reed and anchor Jo Park moderate.' };
    const bubble = await pickBubble(scripted(noEventRules), input([candidate]), { defectSink: sink });
    assert.notEqual(bubble, null, 'a copy with no event words passes the support check; the rules below are what stop the original');
  });

  test('the original copy is refused as a fact about the event, and the refusal is reported', async () => {
    const { out, sink } = defectsOf();
    const bubble = await pickBubble(scripted(moderatorCopy), input([candidate]), {
      defectSink: sink,
      eventDate: EVENT_DATE,
      nowMs: () => NOW,
    });
    assert.equal(bubble, null);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.kind, 'event_fact_refused');
  });

  test('a fact about the event from a vetted dossier is the one way it can air', async () => {
    const { out, sink } = defectsOf();
    const vetted: CandidateFact = { ...candidate, prevetted: true };
    const bubble = await pickBubble(scripted(moderatorCopy), input([vetted]), { defectSink: sink, eventDate: EVENT_DATE, nowMs: () => NOW });
    assert.notEqual(bubble, null);
    assert.equal(bubble!.prevetted, true);
    assert.equal(out.length, 0);
  });

  test('a source dated before the event is not allowed to describe "the debate" as if it were this one', async () => {
    const { out, sink } = defectsOf();
    // No housekeeping words, so only the date rule can stop it.
    const copy: SelectionResult = {
      emit: true,
      kind: 'topic_context',
      headline: 'Debate on the Senate race',
      detail: 'The debate will be moderated by political reporter Sam Reed and anchor Jo Park.'.replace('moderated by', 'led by'),
      source_index: 0,
      evidence_quote: 'political reporter Sam Reed and anchor Jo Park',
      relevance: 0.6,
    };
    const snippetCandidate: CandidateFact = {
      headline: 'x',
      detail: 'y',
      source: { ...oldDebateSource, snippet: 'The debate will be led by political reporter Sam Reed and anchor Jo Park.' },
    };
    const refused = await pickBubble(scripted(copy), input([snippetCandidate]), { defectSink: sink, eventDate: EVENT_DATE, nowMs: () => NOW });
    assert.equal(refused, null);
    assert.equal(out[0]!.kind, 'wrong_event_source');

    // The same copy from a source published after the event begins is allowed to stand.
    const recent: CandidateFact = { ...snippetCandidate, source: { ...snippetCandidate.source, published: '0 days ago' } };
    const allowed = await pickBubble(scripted(copy), input([recent]), { defectSink: sink, eventDate: EVENT_DATE, nowMs: () => NOW });
    assert.notEqual(allowed, null);
  });

  test('a record_context subject must be one of the entities the pass resolved', async () => {
    const { out, sink } = defectsOf();
    const record: SelectionResult = {
      emit: true,
      kind: 'record_context',
      subject_roster_id: 'spk_OTHER',
      headline: 'Voted against the 2022 dredging appropriation',
      detail: 'Roll call 118 on March 3, 2022 failed 41-59.',
      source_index: 0,
      evidence_quote: 'voted against the 2022 dredging appropriation (roll call 118)',
      relevance: 0.8,
    };
    const rc: CandidateFact = {
      headline: 'h',
      detail: 'd',
      source: { url: 'https://records.example/118', publisher: 'records.example', published: '2022-03-03', snippet: 'Reyes voted against the 2022 dredging appropriation (roll call 118). The vote failed 41-59 on March 3, 2022.' },
    };
    const refused = await pickBubble(scripted(record), { ...input([rc], ['spk_REYES']), topic: 'harbor dredging' }, { defectSink: sink });
    assert.equal(refused, null);
    assert.match(out[0]!.detail, /not one of the entities/);

    const ok = await pickBubble(scripted({ ...record, subject_roster_id: 'spk_REYES' }), { ...input([rc], ['spk_REYES']), topic: 'harbor dredging' }, { defectSink: sink });
    assert.equal(ok?.subject_roster_id, 'spk_REYES');
  });
});

describe('the track: an event-introduction topic costs nothing and airs nothing', () => {
  const ROSTER: RosterEntry[] = [
    { id: 'spk_A', name: 'Alder', full_name: 'Ann Alder', role: 'participant', bound_diarization_id: 1 },
    { id: 'spk_B', name: 'Birch', full_name: 'Bo Birch', role: 'participant', bound_diarization_id: 2 },
  ];

  test('the fifth-run topic is skipped before any retrieval or selection call', async () => {
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_EV', clock, onSubscriberError: (r) => { throw r.error; } });
    createPolicyEngine(bus);
    const llm = new FakeLlmClient([
      { type: 'success', data: { topic: 'Democratic senate debate introduction and format', topic_changed: true, entities: [] } },
    ]);
    let retrievals = 0;
    const retriever: Retriever = {
      name: 'counting',
      retrieve: async (): Promise<RetrievalResult> => {
        retrievals++;
        return { sources: [oldDebateSource], empty: false };
      },
    };
    const bubbles: Envelope<'context.bubble'>[] = [];
    bus.on('context.bubble', (e) => bubbles.push(e));
    const defects: ContextDefect[] = [];
    const track = attachContextTrack({ bus, llm, retriever, roster: ROSTER, eventDate: EVENT_DATE, onDefect: (d) => defects.push(d) });

    const payload: UtterancePayload = {
      text: 'Good evening and welcome to the debate.',
      speaker: { diarization_id: 1, roster_id: 'spk_A', label: 'Alder', binding: 'auto' },
      media_ts_start: 31,
      media_ts_end: 34,
      asr_confidence: 0.95,
      low_confidence_spans: [],
      suppressed: false,
    };
    clock.advanceTo(31);
    bus.emit('utterance', payload, 31);
    await track.settle();

    assert.equal(llm.callCount, 1, 'only the topic detection call: no selection call was paid for');
    assert.equal(retrievals, 0);
    assert.equal(bubbles.length, 0);
    assert.deepEqual(defects, []);
    track.stop();
  });
});

describe('the selection prompt', () => {
  test('forbids facts about the event and sources about another one', () => {
    assert.match(SELECTION_SYSTEM_PROMPT, /Never write about the EVENT ITSELF/);
    assert.match(SELECTION_SYSTEM_PROMPT, /dated before today's event/);
    assert.match(SELECTION_SYSTEM_PROMPT, /exactly one of the roster ids/);
  });

  test('is above the Sonnet 5 cache minimum with margin (it was ~738 estimated tokens and did not cache)', () => {
    assert.ok(estimateTokens(SELECTION_SYSTEM_PROMPT) >= CACHE_MINIMUM_TOKENS[SONNET_5] * 1.25, `~${estimateTokens(SELECTION_SYSTEM_PROMPT)} estimated tokens`);
  });
});
