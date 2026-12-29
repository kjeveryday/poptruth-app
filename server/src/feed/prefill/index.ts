// ── Roster pre-fill — routing ────────────────────────────────────────────────
//
// PRD live-event-feed.md §4.7 rules 26-29. Regex first (title-regex.ts); on a
// miss — zero names, or exactly one (§5: "Regex returns one name, not two →
// Treat as a miss") — and only then, one model call (model-prefill.ts). Two
// names from the regex is enough to skip the model call entirely (rule 26):
// the regex is free, instant, deterministic, and already debugged.
//
// This is the only file that mints roster ids (newId('speaker')), regardless
// of which path produced the names — keeping id minting in one place means
// neither path has to know or care how the roster it hands back gets IDs.
//
// Non-goals: no merging of regex and model results (rule 26 says the regex
// result, when it fires, is final), no operator-editing logic (PRD §3.5 —
// that is the control API's job), no persistence.

import { newId } from '../../core/ids.ts';
import type { RosterEntry } from '../../core/envelope.ts';
import type { LlmClient } from '../../llm/index.ts';
import { isRegexMiss, parseSpeakersFromTitle } from './title-regex.ts';
import { modelPrefill } from './model-prefill.ts';
import type { PrefillInput, PrefillResult, RosterPrefiller } from '../types.ts';

function mintRosterEntry(name: string): RosterEntry {
  return { id: newId('speaker'), name, role: 'participant', bound_diarization_id: null };
}

export class DefaultRosterPrefiller implements RosterPrefiller {
  readonly #llm: LlmClient;

  constructor(llm: LlmClient) {
    this.#llm = llm;
  }

  async prefill(input: PrefillInput): Promise<PrefillResult> {
    const names = parseSpeakersFromTitle(input.title);

    // Rule 26: two (or more) names from the regex populate the roster and
    // SKIP THE MODEL CALL ENTIRELY. Rule 27: regex results populate `name`
    // only — full_name stays empty, role defaults to "participant".
    if (!isRegexMiss(names)) {
      return { roster: names.map(mintRosterEntry), method: 'regex' };
    }

    // §5: a single name is still a miss — fall through to the model call
    // exactly as the zero-names case does.
    const outcome = await modelPrefill(this.#llm, input);

    if (outcome === null || outcome.participants.length === 0) {
      // Rule 29's failure modes, plus the (non-failure) case where the model
      // ran cleanly but found nobody — either way there is nothing to show
      // the operator, so both collapse to the same "empty" result.
      return { roster: [], method: 'empty' };
    }

    const roster: RosterEntry[] = outcome.participants.map((p) => ({
      id: newId('speaker'),
      name: p.name,
      ...(p.full_name !== undefined ? { full_name: p.full_name } : {}),
      role: p.role,
      bound_diarization_id: null,
    }));

    return {
      roster,
      method: 'model',
      ...(outcome.event_date !== undefined ? { event_date: outcome.event_date } : {}),
    };
  }
}
