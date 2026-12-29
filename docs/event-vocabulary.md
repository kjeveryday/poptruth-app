# InTruth Event Vocabulary

Every event emitted by any component during a session, in one place.

**This document is the research export's only documentation.** The raw event log *is* the
export — there is no separate transformation or export format — so this file is what
stands between a log slice and being unusable by anyone who wasn't in the room when it
was built. If you change an event, change this document in the same commit.

---

## The envelope

Every event, from every component, uses this shape.

```json
{
  "v": 1,
  "id": "evt_01J8X2K9",
  "session_id": "ses_01J8X2A0",
  "type": "utterance",
  "seq": 1247,
  "emitted_at": "2026-07-30T20:14:33.221Z",
  "media_ts": 1834.22,
  "payload": {}
}
```

| Field | Type | Meaning |
|---|---|---|
| `v` | int | Envelope version. `1` today. |
| `id` | string | Globally unique event id. |
| `session_id` | string | The session this belongs to. |
| `type` | string | One of the types below. |
| `seq` | int | Monotonic per session from 1. **Gapless** — a gap means an event was lost. |
| `emitted_at` | ISO 8601 | Wall clock at emission. |
| `media_ts` | float | Seconds since session media start. |
| `payload` | object | Type-specific. |

### Reading `media_ts` vs `emitted_at`

**For any analysis of what happened in the event, use `media_ts`.** It is the position in
the source media, so it is comparable across sessions and stable regardless of how fast
the pipeline was running.

`emitted_at` is wall clock at the moment our system produced the event. It is useful for
one thing only: measuring our own latency, by comparing it to the `media_ts` of the
utterance that triggered the work. It is **not** a timeline of the event and must never be
used to order or align anything the audience saw — the broadcast runs on a ~45 second
delay, so wall clock and audience experience are systematically offset.

---

## Channels

| Channel | Durable | Contents |
|---|---|---|
| **Main bus** | Yes | Everything in this document. Persisted to the log in `seq` order. |
| **Interim channel** | No | Partial, unstable ASR results for the on-screen ticker. No `seq`, never persisted, **never appears in the export.** |

Analysis should never need the interim channel. If a finding depends on unstable
transcript text, it is a finding about words nobody said.

---

## Naming

`domain.action`, past tense for things that happened (`turn.changed`, `session.started`).
A bare noun where the event *is* the thing (`utterance`, `verdict`). Prefer adding a new
type over changing an existing one.

---

## Session lifecycle

Emitted by the **live event feed**.

### `session.created`
Session registered. Nothing is running yet; the roster can still be edited.
```json
{ "title": "...", "source_type": "rtmp", "language": "en", "roster": [],
  "blocklist_version": "1.1.0",
  "source_policy": { "mode": "allowlist", "allowlist_version": "0.1.0", "allowlist_status": "DRAFT",
                     "allowed_domains": ["riverbend-courier.example"],
                     "interested_domains": ["advocacy-group.example"] } }
```
`source_type` is `file` · `rtmp` · `url` · `stdin` (sound captured elsewhere and piped in: the app's shared browser tab). `url` is ffmpeg pulling a media URL (HLS, RTMP,
HTTP, or a YouTube/Twitch page resolved to one); it is what a live run from a stream
reports, and it is the real source, not a default.
`blocklist_version` is the source-blocklist version in force for the session. It is
optional; absent means the policy in force is unknown, which is itself worth being able
to see. **Any analysis of which sources were citable must read this rather than assuming
the current blocklist** — the list is a versioned editorial artifact
(`docs/source-blocklist.md`) and a verdict from an earlier session was produced under an
earlier policy.

`source_policy` is the rest of the source policy the session ran under; absent on a session
recorded before it existed (read that as `mode: "blocklist"`, nothing declared). `mode` is
`blocklist` (every source usable unless the blocklist names it) or `allowlist` (a source must
be on `docs/source-allowlist.json`, or declared for this event, AND not on the blocklist).
In allowlist mode `allowlist_version` and `allowlist_status` (`DRAFT` until the owner approves
the list) say which list, and `allowed_domains` are the tier-4 domains the operator declared for
this event. `interested_domains` (either mode) are domains the operator declared as having a
stake in the event: their sources are marked `interested`. A past verdict is judgeable against
the policy in force only with all of these.

### `session.started`
Media is flowing. `media_ts` zero point is set here. For a live source (`rtmp`, `url`)
that is the first byte of audio, not process start — the delayed video OBS plays starts
its own clock from the same ffmpeg process at the same moment.
```json
{ "started_at": "2026-07-30T20:00:00Z", "source_type": "rtmp" }
```

### `session.ended`
```json
{ "reason": "operator_stop", "duration_s": 5412, "utterance_count": 1893 }
```
`reason` is `operator_stop` · `media_ended` · `source_lost`.

`abandoned_phases` is optional and absent when every shutdown stage finished:
`[{ "phase": "rhetoric.settle", "cause": "deadline" }]`. Shutdown gives each stage a deadline
(`feed.stop`, `verdict.settle`, `context.settle`, `rhetoric.settle`, `pre_air_holds.drain`); a stage
that passes it, throws, or is cut short by a second Ctrl-C is listed here (`cause` is `deadline` ·
`error` · `forced`) and shutdown carries on. **If it is present, the tail of the record may be
incomplete**: a track still working when its stage was abandoned never got to emit, and one that
finishes late can emit after `session.ended`. A process that has to exit without finishing
writes `session.ended` itself, with a `shutdown` entry (`cause: "deadline"`).

---

## Transcript

Emitted by the **live event feed**.

### `utterance`
A finalized, speaker-attributed utterance. The primary unit of the transcript.
```json
{
  "text": "inflation peaked at 9.1 percent in 2022",
  "speaker": {
    "diarization_id": 0,
    "roster_id": "spk_01J8X2B1",
    "label": "Harris",
    "binding": "auto",
    "basis": "self_introduction"
  },
  "media_ts_start": 1834.22,
  "media_ts_end": 1839.10,
  "asr_confidence": 0.94,
  "low_confidence_spans": [ { "start": 21, "end": 24, "confidence": 0.41, "kind": "numeral" } ],
  "suppressed": false
}
```

**`suppressed: true` means the utterance as a whole was not trustworthy enough to
analyse**: its mean word confidence is low, a large share of its words are in
low-confidence spans, or a numeral is. The utterance is still recorded because the
transcript would otherwise have holes, but every analysis track skips it. Any study of
what the system *acted on* should filter these out; any study of *what was said* should
keep them and treat the text as unreliable. **A single doubtful name does not suppress an
utterance** (it did, before the first real debate, and removed clean speech): the doubt is
carried on the span instead.

`low_confidence_spans[].kind` is present when a doubtful span is something a claim could
rest on, and absent for an ordinary word: `numeral`; `proper_noun` (a name the pipeline was
not told to expect); `expected_name` (a roster member or supplied keyterm in a doubtful
spelling — the ASR struggling with a name it was given, not a stranger). Party and
nationality words ("Democratic") carry no kind. **For analysis:** a verdict whose claim
contains a `numeral` or `proper_noun` span of its source utterance rests on a transcription
the ASR was unsure of; logs from before `kind` existed have none, so treat absence there as
"not labelled", not "not doubtful".

`speaker.roster_id` is null for off-roster voices; `label` will be `Moderator` or
`Unknown`.

`speaker.basis` is what the name rested on when the line was attributed: `operator`,
`self_introduction`, `roster_introduction`, `moderator_address` (the three name cues, see
`speaker.reassigned`), `order` (first-voice-heard order, or where a swap left the voice:
**a guess**), or `none` (off-roster). A line whose own words are the introduction already
carries it. **For analysis:** every line with `basis: "order"` was named before anything
confirmed who the voice was; see `claim.speaker_unconfirmed` for the claims that rest on one.
Absent in logs from before 2026-10-14.

### `turn.changed`
The speaker changed between utterances. Emitted immediately before the new speaker's
first utterance.
```json
{ "from_roster_id": "spk_01J8X2B1", "to_roster_id": "spk_01J8X2C2" }
```

---

## Speaker binding

Emitted by the **live event feed**.

**A guessed name never airs (owner, 2026-10-14: "Air with no name, but the producer can
assign on the backend").** A line's name is a guess while its voice is bound by
first-voice-heard order alone (`utterance.speaker.basis: "order"`), or where a system swap
left it (`speaker.reassigned` with `displaced`). A card drawn from such lines airs on time
with no name, the scoreboard credits no one with it, and the ticker shows no name. It is
named in place the moment a name cue confirms the voice (`speaker.confirmed`, or a
`speaker.reassigned` with a `basis`) or the producer assigns it (`speaker.reassigned` with no
`basis`, or `speaker.confirmed` with `basis: "operator"`). The producer corrects and never
approves: nothing waits for an assignment, and with the control page closed cards still air,
unnamed. The rule is `server/src/core/speaker-replay.ts` (`line`, `claimNamed`), shared by the
overlay, the scoreboard and the log page.

### `speaker.bound`
A diarization id was mapped to a roster entry.
```json
{ "diarization_id": 0, "roster_id": "spk_01J8X2B1", "method": "auto" }
```
`method` is `auto` (bound in roster order on first appearance) or `operator`.

### `speaker.reassigned`
A binding was corrected — by the operator, or by the system from what it heard (below).
**Applies retroactively** — every prior utterance from that diarization id with
`media_ts_start` at or after `from_media_ts` (every one, when it is absent) is re-attributed,
and downstream findings are re-labelled or retracted.
```json
{ "diarization_id": 0, "from_roster_id": "spk_01J8X2B1", "to_roster_id": "spk_01J8X2C2", "from_media_ts": 115.25 }
```

**A correction the system made carries `basis` and `evidence_text`; an operator's carries
neither.**
```json
{ "diarization_id": 1, "from_roster_id": "spk_01J8X2B1", "to_roster_id": "spk_01J8X2C2",
  "basis": "self_introduction", "evidence_text": "My name is Tariq Al Nour." }
```
`basis` is one of three kinds of evidence, the only three that change a binding by themselves:

- `self_introduction`: a voice, within its first five utterances (counted afresh if the id
  was silent for 60 s), said "my name is X" / "I'm X" / "I am X" and X matched a roster
  member (matching tolerates the ASR's spelling drift; the transcript text itself is never
  rewritten).
- `roster_introduction`: a voice named two or more participants in the third person within
  20 s while bound to one of them. Nobody introduces themselves next to their opponent, so
  it is the moderator; it is moved onto the roster's single moderator entry, and the voice
  that held that entry swaps into its place. (Seen when a voice-over or cold open took the
  first roster slot and the real moderator was bound to a candidate.)
- `moderator_address`: the moderator handed the floor to a voice with **no name** by the same
  participant's name twice, with at least 20 s of speech from that voice since the first. It
  does not count when the voice was ever handed the floor under another name, when it has said
  that name itself (a co-moderator does; a candidate does not), when the sentence was a thank
  you, or when the producer dismissed the suggestion. (Seen when a one-line voice-over took a
  candidate's roster slot and he spoke unnamed for the rest of the debate.)

`evidence_text` is the sentence, verbatim. Otherwise, a moderator naming the next speaker only
corroborates a binding, or raises a suggestion on the control page for the operator to
accept; neither is an event, and an accepted suggestion is an ordinary operator
`speaker.reassigned` with no `basis`. Precedence is operator, then self-introduction, then
roster introduction, then moderator address, then first-voice-heard order; a cue never
changes or displaces a voice that carries evidence at least as strong, and no automatic
correction ever overrides an operator's binding.

**One diarization id can cover two people** (the voice-over, then a candidate, both id 0),
so a correction says where it starts. `from_media_ts` is present on every correction the
system makes and on an operator correction of a voice a system correction already split;
lines of that id before it keep whatever attribution they had. Where it starts:

- the voice a cue is about: the start of its current stretch — its first line, or its first
  line after more than 60 s of silence (an id silent that long may be someone else when it
  returns; the same window resets the self-introduction count);
- a voice displaced by a swap: the start of its current stretch, or the moment of the swap
  if it has been silent more than 60 s; **and always the moment of the swap when it is
  pushed off a moderator entry** — it held that entry because it spoke before the real
  moderator (a voice-over or a cold open, far more often than a candidate), and nothing
  heard says its earlier lines were the candidate whose entry it is left holding;
- an operator correction: where the producer chose on the control page — **this voice's
  current stretch** (its first line, or its first after more than 60 s of silence; the cards
  already drawn from it are relabelled) or **from now** (the media time of the click; what it
  said before keeps its attribution). An assignment with no choice (the swap button, an older
  page) covers the span the voice's current binding covers: the whole voice (no
  `from_media_ts`) unless a system correction split it, then from that same point. The
  producer vouches for both voices of a swap they make.

The second half of a **system** swap carries `displaced: true`: the voice pushed off the entry
lands on the other voice's old entry only because that is where the swap leaves it. Its new
name is a guess, as unconfirmed as speaking order, and does not air.
```json
{ "diarization_id": 0, "from_roster_id": "spk_01J8X2C2", "to_roster_id": "spk_01J8X2B1", "from_media_ts": 84.57,
  "basis": "roster_introduction", "evidence_text": "…", "displaced": true }
```

`speaker.bound` needs no time range: it is emitted the first time an id is heard, so it
covers everything that id said until a `speaker.reassigned` says otherwise. To get a line's
final attribution, replay every `speaker.reassigned` for its id in seq order and keep the
last one whose `from_media_ts` is absent or not after the line's `media_ts_start`
(`server/src/core/speaker-replay.ts` does exactly this for the record, the log page and the
overlay). A log from before 2026-10-14 has no `from_media_ts` anywhere, and each of its
corrections covers the whole id, as it did when it was written.

A correction is normally preceded, for a voice heard for the first time, by the order-based
`speaker.bound` for the entry it is then moved off, in the same instant: the first utterance
of a voice that introduces itself is attributed to the corrected entry, but the log shows
both steps. A system swap is two events with the same `basis`, as for an operator swap.
**For analysis:** a `speaker.reassigned` with a `basis` is a measurement of how often
first-voice-heard order is wrong; a session with none is not evidence that order was right.

**A swap is two events, emitted back to back in the same synchronous call.** Handing a
voice the roster entry another voice holds exchanges the pair: the voice the operator
named first (`A`: entry X to entry Y), then the displaced voice (`B`: entry Y to entry X).
A consumer that handles each event independently, in seq order, ends in the right state —
but one that keys a "current speaker" on roster id alone sees X→Y then Y→X and can
momentarily collapse both voices into one between the two events. If either side was
unbound, that side's `from_roster_id` / `to_roster_id` is `null`. The operator page's
"swap" button and its per-voice "assign to an occupied name" both produce exactly this.

When analysing attribution, note that the log preserves both the original and the
correction. What aired at the time is not necessarily what the record shows as correct.

### `speaker.confirmed`
A voice's existing binding stopped being a guess. **Nothing moved**: its lines (from
`from_media_ts`, or all of them) keep the same person, and from here they air with the name.
```json
{ "diarization_id": 1, "roster_id": "spk_01J8X2B1", "basis": "self_introduction", "from_media_ts": 115.25,
  "evidence_text": "My name is Tariq Al Nour." }
```
`basis` is a name cue (`self_introduction`, `roster_introduction`, `moderator_address`) that
agreed with a binding speaking order made — emitted once, the first time something agrees, and
`from_media_ts` is the start of the voice's current stretch — or `operator`: the producer
assigned the voice to the person it was already bound to (no `evidence_text`; `from_media_ts`
per the producer's choice, as for `speaker.reassigned`). It is a separate event, not a
same-entry `speaker.reassigned`, because a reassignment reads to the rhetoric track as a
changed target, and it retracts findings for that.

**For analysis:** to know whether a line aired named, replay `speaker.reassigned` and
`speaker.confirmed` up to the seq of the item's `decision` (`SpeakerCorrections.line(...,
uptoSeq)`). The log projection does this and reports `speaker.named_later: { at, by }` on an item
that aired unnamed and was named afterwards. A log from before 2026-10-14 has none of these and
no `utterance.speaker.basis`; read its lines as named, as they were shown.

---

## Source health

Emitted by the **live event feed**.

### `source.degraded`
```json
{ "component": "rtmp", "detail": "publisher disconnected", "retry_count": 1 }
```

### `source.restored`
```json
{ "component": "rtmp", "downtime_s": 4.2 }
```
Audio during the gap is lost and never backfilled. A gap between the `media_ts` of these
two events is missing transcript, not silence.

`restored` means audio is flowing again, not that a process was restarted. For `rtmp` and
`url` sources the gap is padded with silence in the PCM stream so `media_ts` stays equal to
elapsed stream time; the transcript has no words in the gap, and the audio the analysis
saw there is silence.

`component` values: `rtmp`, `url` (ingest), `asr` (the ASR connection), and
`asr.diarization`.

### `source.degraded` / `source.restored` with `component: "asr.diarization"`
Raised once per ASR reconnect. Deepgram numbers speakers from zero on every new connection,
so a diarization id bound to a roster entry before the reconnect may now identify a
different person — and the roster binding is by id, so utterances after the reconnect can be
attributed to the wrong participant **without any other signal**. The pipeline cannot tell
which ids moved and does not try to re-identify voices.
```json
{ "component": "asr.diarization", "detail": "ASR reconnected: speaker ids restart on a new connection, so earlier roster bindings may now be wrong", "retry_count": 0 }
```
It raises the operator's `source_degraded` alert, which stays open until the operator
reassigns or confirms a speaker (`speaker.reassigned`, or `speaker.bound` with
`method: "operator"`), or until the operator checks and confirms the names are right
(control page, "Names are right"), at which point a matching `source.restored`
(`{ "component": "asr.diarization", "downtime_s": <seconds stale> }`) closes it. A
confirmation emits **no** `speaker.reassigned` (nothing changed, and a same-binding reassign
would look like a changed target to the rhetoric track), so the restore is the whole record
of it.
**For analysis: utterances between a `source.degraded` and `source.restored` of this
component should be treated as having unverified speaker attribution.**

---

## Analysis output

These are the three tracks' products. All three carry `confidence` and
`confidence_label`, and each track computes confidence its own way — see the note at the
end of this section.

### `verdict`
Emitted by the **verdict track**.
```json
{
  "claim": "inflation peaked at 9.1 percent in 2022",
  "claim_label": "Inflation peak in 2022",
  "verdict": "TRUE",
  "explanation": "BLS data shows CPI peaked at 9.1% year-over-year in June 2022.",
  "speaker_roster_id": "spk_01J8X2B1",
  "source_utterance_ids": ["evt_01J8X2K9"],
  "sources": [
    {
      "url": "...", "title": "...", "publisher": "bls.gov", "published": "2022-07-13",
      "snippet": "The Consumer Price Index for All Urban Consumers rose 9.1 percent over the 12 months ending June 2022.",
      "quote": "rose 9.1 percent over the 12 months ending June 2022"
    }
  ],
  "panel": {
    "outcome": "unanimous",
    "lens_verdicts": { "refute": "TRUE", "sourcing": "TRUE", "framing": "TRUE" }
  },
  "confidence": 0.92,
  "confidence_label": "HIGH",
  "prior_check": {
    "publisher": "PolitiFact", "rating": "Mostly True",
    "url": "...", "review_date": "2024-03-01T00:00:00Z", "stale": false
  }
}
```
`claim_label` (optional) is a 3-6 word name for the claim, written by the fast pass for a
card header; readers fall back to cutting the claim at a word boundary when it is absent
(events recorded before it existed).

`unsupported_part` (optional) is set when a lens that voted for the aired verdict named a
part of the claim that no source establishes although the verdict rests on it (a structured
field of the lens output, never read out of the explanation). `confidence` is then capped at
0.70, under the verdict track's air threshold, so the card airs marked rather than at full
confidence; the verdict itself is unchanged. It is the claim's own words when the lens copied
them exactly (preferred), otherwise the lens's wording. Sixth run: a two-part claim aired at
0.92 while the panel said nothing confirmed its second part.

`prior_check` (optional) is set when a professional fact-check of the *same* assertion was
found (Google Fact Check Tools, matched by `factcheck/`) **and that review names this speaker as
the claimant** (`speaker_match: confirmed`): `rating` is the publisher's own
wording, `stale` marks a review old enough that the facts may have changed. It is context
shown beside the verdict ("Previously fact-checked by X"); it never decided the verdict. A
review that does not name who made the claim is never presented as a check of this speaker:
it sets no `prior_check` (from 2026-10-14; earlier records may carry one), and is only evidence
among the `sources`.
The review also appears among `sources` (as one more piece of evidence the panel saw), where
a lens may have cited it for a `quote` like any other source.

`verdict` ∈ `TRUE` · `SUBSTANTIALLY TRUE` · `FALSE` · `MISLEADING` · `UNVERIFIABLE`.
`UNVERIFIABLE` is filtered before display and should not appear in aired output.

**What the ratings mean.** These are the definitions the verification panel's lenses are given
(`server/src/verdict/definitions.ts` is the single source; the public methodology data and this
section state the same words, and a test fails if they drift):

- **TRUE** — the primary elements of the claim are accurate and nothing significant is missing.
- **SUBSTANTIALLY TRUE** — the core is accurate; a secondary detail is off, rounded, or needs clarification.
- **MISLEADING** — accurate in part, but omitted or distorted context changes the overall impression.
- **FALSE** — the primary elements are demonstrably inaccurate.
- **UNVERIFIABLE (never aired)** — the evidence does not settle it.

Principles applied with them (each has a worked example in the lens prompt):

1. Rate the specific wording as spoken
2. The burden of proof is on the speaker
3. Judge by what was known when it was said
4. No gotchas (a slip of the tongue, rounding, or an approximation that does not change the point is not penalised)
5. A number is wrong only when the difference is material and in the direction that helps the speaker (an understatement is not a falsehood)
6. Out of context is MISLEADING, not FALSE
7. The same standard applies whoever is speaking

**Sources carry their evidence.** `snippet` is the excerpt of the source the panel lenses
were shown (a search-result snippet or the search API's citation excerpt, capped at 400
characters; never a fetched page). `quote` is the receipt: a verbatim substring of that
`snippet` which a lens cited for the aired verdict. Each lens may cite up to three sources (its
best, and up to two more that independently support it), and the receipts of the lenses that
voted for the aired verdict are combined: at most one per source, per publisher (registrable
domain) and per passage, at most four. It is present only on sources a lens
leaned on, and only after a mechanical substring check (whitespace, case, smart quotes and
dashes are normalised, nothing else). It is stored in whole words: where the lens's quote ran
into a word the search provider cut ("...to connect st"), or began inside one, the partial word
is trimmed off before the quote is stored, and a quote with fewer than 15 characters left is
not a receipt. The trimmed quote is still a verbatim part of the `snippet` (or of the title, for
`quote_is_title`). Records before 2026-10-14 may hold a fragment there; the card face and the
log page tidy it for display. **A `verdict` event always has at least one source with a
`quote`** — a verdict with no sources, or with no verified quote, does not air; the track emits
a `pipeline.stage` with `detail` `dropped: no evidence` or `dropped: no evidence (no verified
quote)` instead. Sources that carry a `quote` are listed first, so `sources[0]` is the best
receipt. `bias_rating` is no longer set by the verdict track (there is no real rating data
source); the field remains optional on `SourceRef`.

In allowlist mode each entry of `sources` carries `tier` (1 primary or official record,
2 wire service or IFCN-signatory fact-checker, 3 news organisation, 4 declared for the event),
and sources that carry a `quote` are ordered by tier before anything else (a primary record
before a wire service or fact-check, before news, before a declared source). Absent in
blocklist mode.

Each entry of `sources` may carry two marks, both absent when false. `self_reported: true`:
the excerpt only reports the claimant asserting the claim, or the source is the claimant's own
site, or the page is an interview with the claimant ("Interview:", "Q&A", "Exclusive: <Name>
on <topic>", "<Name> discusses ...": the claimant's own platform, whatever person the excerpt is
written in); it shows what was claimed and cannot verify it. `interested: true`: the publisher has a
stake in the race (the class rule, a participant's own site, or a domain the session
declared). A marked source is kept on the list but never carries a `quote`.

The title has marks of its own. `title_self_reported: true`: the headline only reports the
claimant asserting the claim ("<Name> says ..."), so the title may not be quoted (the excerpt
still may). `title_disputes_claimant: true`: the headline reports the claimant's assertion *as*
false, misleading, exaggerated or disputed ("<Name> falsely claims ...", or "<Name> says ...:
that is misleading"), and shares the claim's content words. That is the publisher's finding,
not the claimant's word: the title stays quotable, and the lenses are told it disputes the
claimant. The two are never set together. "Fact check:" on its own does not count as a
finding.

`panel.outcome` ∈ `unanimous` · `split` · `overturned`. `split` means the three lenses
disagreed and the item aired *showing* that disagreement. TRUE and SUBSTANTIALLY TRUE count
as one judgment for this purpose (three lenses voting TRUE / TRUE / SUBSTANTIALLY TRUE are
`unanimous`, and the verdict that airs is the more conservative, SUBSTANTIALLY TRUE);
FALSE and MISLEADING do not, and UNVERIFIABLE does not agree with a definite verdict.
`lens_verdicts` always carries each lens's own vote, so a `unanimous` item can show two
different verdicts there. Before 2026-10-13 any difference of wording was a `split`, and 6
of the 8 verdicts in the first real debate were.

**Who `speaker_roster_id` names.** It is the speaker of the utterance(s) listed in
`source_utterance_ids` — the lines the claim was drawn from — never the speaker holding
the floor elsewhere in the window. If those lines were spoken by more than one voice, the
speaker with strictly the most lines is named; a tie (or a tie with an unbound voice)
leaves it `null`, and a claim that cannot be traced to any line has `source_utterance_ids: []`
and `null`. The scoreboard and recap apply the same rule over the same ids (with
`speaker.reassigned` replayed), so a card and the tally cannot name different people.

### `claim.unrated`
Emitted by the **verdict track**. A claim the fast pass extracted as check-worthy that
ended without a `verdict`. Not every pipeline exit is a gap in checking: a duplicate is
simply not re-checked. The others are claims that were said and could not be rated.
```json
{
  "claim": "she closed the Eastside clinic in her first year",
  "speaker_roster_id": "spk_01J8X2B1",
  "source_utterance_ids": ["evt_01J8X2K9"],
  "reason": "no_evidence"
}
```
`reason` ∈ `duplicate` · `no_evidence` · `unverifiable` · `no_convergence` · `lens_errors` ·
`doubtful_transcript` · `only_self_reported` · `only_interested` · `off_allowlist` ·
`number_not_contradicted` · `thin_evidence`.
`no_evidence` and `unverifiable` are both the panel converging on UNVERIFIABLE; the first
means retrieval returned nothing, the second that sources existed and did not settle it.
`no_evidence` is also what a claim becomes when retrieval did not finish in time (the
per-claim retrieval deadline, default 8 s; the cause is in the `retrieval_error` defect, not
in this event) or came back with sources that carry no excerpt text.
`only_self_reported`: sources with excerpts were found, and every one only reports the
claimant saying the claim (or is the claimant's own site), so none can be the basis of a
receipt; the panel was not run and the fast pass's provisional verdict does not stand in.
`only_interested`: the same, because every one is published by a party with a stake in the
race (see `docs/source-blocklist.md`, "Class rule: interested sources"). If both apply it is
`only_self_reported`. `off_allowlist` (allowlist mode only): retrieval returned results, and
every one was thrown away for being off the allowlist, so the claim has nothing to rate against
*only because of the list*. It is the number the owner reads to see what the list costs; a claim
the web simply had nothing on stays `no_evidence`.
`no_convergence` means the three lenses disagreed three ways; `lens_errors` that two or
more lenses failed. `doubtful_transcript` means the claim's key number or name sits in a
low-confidence span of a source utterance (`low_confidence_spans` of kind `numeral` or
`proper_noun`): the claim was not searched for or rated, because a verdict on a mis-heard
figure is worse than none. Such a claim does not reserve a dedup slot, so a clearer repeat of
it is still checked.
`number_not_contradicted` means the panel rated the claim FALSE or MISLEADING, but the only
figures its receipts can be compared with the claim's differ by rounding (within 5%, at 100 or
more) or by an understatement of something the speaker credits themselves with ("visited",
"attended", "created": a source's "more than 500 events" against a claim of 475). That is not
a falsehood, and the check does not call it true either: it is not rated. Percentages and years
never take this path. See `server/src/verdict/figures.ts`.
`thin_evidence` means the panel reached a rating, but its receipts did not clear the evidence
bar (`server/src/verdict/evidence-bar.ts`, the owner's rule): a rating airs only when at least
two independent sources each carry a quote that supports it, or at least one strong source does
(tier 1, an official record, or tier 2, a wire service or IFCN fact-checker, as
`docs/source-allowlist.json` classifies it, in either source-policy mode; this classifies and
never admits or removes a source). Independent means a different registrable domain, neither
`self_reported` nor `interested`, and not the same quote text republished at another domain. A
disputing headline (`title_disputes_claimant`) counts as a quote. The numbers are initial values.

The fast pass extracts only from lines that are new since its previous window, so a
repeated assertion is `duplicate` far less often than it used to be; a `duplicate` now
means the speaker said it again (or the model ignored the instruction and dedup caught it).

A `duplicate` carries no link to the claim it repeats. The log projection finds it the way the live
check did (`newIsDuplicate` over the claims recorded before it, inside the 200 s window), lists it
nowhere, and puts "said again ×N" on the original with the media time of each repeat
(`said_again: { count, at }` on a `verdict` or `unrated` log item). The per-speaker scoreboard has
never counted a duplicate.

**For analysis:** the fast pass no longer discards a claim for being unassessable from
model memory, so these events are where unfamiliar or local claims end up. **Count them
per `speaker_roster_id` alongside rated verdicts** — a scoreboard built only from rated
claims over-represents whoever makes claims the pipeline can settle. The recap projection
exposes them as `unrated`. A log from before this event existed has none, which means
"not recorded", not "none happened".

### `claim.speaker_unconfirmed`
Emitted by the **live event feed** (`server/src/feed/speakers/unconfirmed.ts`, wired in
`main.ts`), immediately after a `verdict` or `claim.unrated`, when the person the claim names
had that name — for the lines the claim was drawn from — from speaking order alone: no name
cue and no operator had confirmed the voice when the claim was attributed.
```json
{ "target_id": "evt_01J8X2M4", "target_type": "verdict", "speaker_roster_id": "spk_01J8X2B1", "diarization_ids": [1] }
```
`diarization_ids` are the voices behind that person's source lines whose binding rested on
order. It is judged from the binding as it stands for each line when the claim is emitted, so
an introduction that confirmed the voice after the line but before the verdict clears it. A
claim that names nobody (`speaker_roster_id: null`) is never marked. **It changes nothing on
air** — the card airs, or not, exactly as it would have; it is a record of risk, also printed
on the console as `[speakers] UNCONFIRMED NAME`. **For analysis:** a marked claim may be
credited to the wrong person; check it against the replayed attribution and the audio before
counting it for or against anyone. A log from before 2026-10-14 has none, which means "not
recorded", not "none happened".

### `verdict.corrected`
Emitted by the **verdict track** (`corrected_by: "system"`) or **producer controls**
(`corrected_by: "producer"`). A verdict that already aired was wrong; this is the
corrected value.
```json
{
  "target_id": "evt_01J8X2K9",
  "from_verdict": "FALSE",
  "to_verdict": "TRUE",
  "explanation": "Revised BLS series shows the figure as stated. The original check used a superseded release.",
  "sources": [ { "url": "...", "publisher": "bls.gov", "published": "2026-07-30" } ],
  "corrected_by": "system",
  "operator_id": null,
  "corrected_at_media_ts": 2410.80,
  "original_media_ts": 1841.60
}
```

**This is the only event that says we were wrong about a fact.** `producer.vetoed`
retracts something from screen and asserts nothing about the truth; `speaker.reassigned`
corrects attribution, not substance. A correction is an affirmative restatement and airs
its own card.

`corrected_by` is `system` (the pipeline caught it) or `producer` (a person did), and it
is shown on screen — the audience is told which, because they are different claims about
how much to trust what follows. `sources` is required: a correction without visible
sourcing asks the audience to accept a reversal on nothing.

**For analysis:** a corrected verdict is still in the log with its original value, and the
correction is appended. To reconstruct what the audience saw at a given moment, use the
original; to report what the record concludes, apply the correction. The scoreboard and
recap follow the corrected value, on the same principle as veto — the tally reflects what
stands, not what briefly appeared.

### `rhetoric.finding`
Emitted by the **rhetoric track**.
```json
{
  "technique": "straw_man",
  "speaker_roster_id": "spk_01J8X2B1",
  "target_roster_id": "spk_01J8X2C2",
  "source_utterance_ids": ["evt_01J8X2K9", "evt_01J8X1A4"],
  "summary": "Characterised the opponent's position as a total ban.",
  "quoted_span":   { "event_id": "evt_01J8X2K9", "text": "...", "media_ts": 1834.22 },
  "referent_span": { "event_id": "evt_01J8X1A4", "text": "...", "media_ts": 1102.85 },
  "confidence": 0.88,
  "confidence_label": "HIGH",
  "lens_votes": { "detector": true, "steelman": false, "receipts": true }
}
```
`technique` ∈ `straw_man` · `whataboutism` · `gish_gallop`.

**Both spans are verbatim substrings of the events they reference**, verified
mechanically before emission. A finding whose spans did not verify was discarded and
never reached the log.

`gish_gallop` findings are structurally different — computed from claim rate rather than
detected by a model, so they carry no spans and no `lens_votes`:
```json
{
  "technique": "gish_gallop",
  "speaker_roster_id": "spk_01J8X2B1",
  "claims_per_minute": 4.2,
  "unsupported_ratio": 0.61,
  "window_s": 180,
  "confidence": 0.91,
  "others": [
    { "speaker_roster_id": "spk_01J8X2B2", "claims": 9, "unsupported": 4 }
  ]
}
```
`others` (added 2026-10-13, optional; absent on older logs) is every OTHER participant's claim
count and unsupported count over the same `window_s`, counted the same way: aired verdicts only,
FALSE or MISLEADING = unsupported. The flagged speaker's own counts are
`claims_per_minute * window_s / 60` and `unsupported_ratio` of that. The overlay's claim-rate
card shows all speakers side by side, never the flagged one alone.

### `context.bubble`
Emitted by the **context track**.
```json
{
  "kind": "record_context",
  "subject_roster_id": "spk_01J8X2B1",
  "topic": "federal minimum wage",
  "headline": "Voted against the 2021 increase",
  "detail": "One of 42 senators opposing the Raise the Wage Act in March 2021.",
  "source": { "url": "...", "publisher": "senate.gov", "published": "2021-03-05", "bias_rating": "center" },
  "confidence": 0.84,
  "relevance": 0.91,
  "prevetted": true
}
```
`kind` ∈ `topic_context` · `record_context`.

`prevetted` (optional, `true` only) marks a bubble written from a dossier fact the owner
checked against its source before the event (`docs/PREP.md`), rather than from a live
search result. Absent on live-retrieved bubbles. Such a bubble still passed the same
snippet-support, eligibility, balance and repetition rules; `source.snippet` is the
dossier's verbatim quote.

`record_context` is subject to a per-speaker balance constraint — see
`prds/context-track.md` §4.6. **Any analysis of even-handedness should count these by
`subject_roster_id`**, and note that some were suppressed by the balance rule rather than
by confidence.

### `context.considered`
Emitted by the **context track**, once for every detection pass it acts on (one every 30 s
of media time at most). Says what the pass read and what became of it: the bubble it emitted,
or the gate that held it and why. **Not on air** — nothing on the overlay subscribes to it.
```json
{
  "topic": "federal minimum wage",
  "topic_changed": true,
  "entities": ["spk_01J8X2B1"],
  "outcome": "held",
  "gate": "busy",
  "detail": "a verdict or rhetoric finding aired at 160.7s; the screen is quiet 20s after",
  "candidates": null,
  "bubble_ref": null
}
```
`outcome` ∈ `selected` · `held`. When `selected`, `gate` is null, `detail` is empty and
`bubble_ref` is the `context.bubble` the pass emitted (recorded just after it). `media_ts` is
the detection pass's, the same as the bubble's.

`gate`, in the order the track checks them:
`doubtful_topic` (the topic rests on a number or name the transcript was unsure of) ·
`no_topic` · `event_topic` (the event's own housekeeping: its introduction, format,
moderators; never searched) · `min_interval` (a bubble aired less than 90 s ago) · `busy` (a
verdict or rhetoric finding aired less than 20 s ago) · `balance` (record context about a
participant already at the balance cap) · `no_candidates` (retrieval returned nothing, or
failed — `detail` says which) · `declined` (the selector chose silence) · `selection` (the
selection call failed, or its choice broke a rule; `detail` starts with the defect kind, e.g.
`unsupported_bubble:`, `event_fact_refused:`) · `repeat` (the fact already aired) ·
`confidence` (record context from an undated source) · `error` (the pass threw).
`min_interval` and `busy` are checked again after selection; `detail` then starts
`after selection:`.

`candidates` is the number of facts offered to the selector (dossier facts plus search
results); null when the pass stopped before retrieval. `detection_failed` (optional, absent
when the detection call succeeded) is set when the topic-detection call failed and `topic` is
the previous topic held over.

**For analysis:** every gate before `no_candidates` costs nothing; from `no_candidates` on,
the pass paid for a search. Counting gates over a session separates correct silence (`busy`,
`declined`, `event_topic`) from a broken track (`no_candidates` with `retrieval failed`,
`selection` with `selection_error`, `detection_failed`). Not `pipeline.stage`: that event
drives the on-air research feed, and a context pass every 30 s would light it up.

### `rhetoric.considered`
Emitted by the **rhetoric track**, once for every turn it acts on: each turn the trigger
closes (on `turn.changed`, after 120 s of monologue, or at session end), whether it was
skipped before the detector or evaluated. Says what set it off and what came of it: the
findings it emitted, or the gate that dropped each candidate. **Not on air** — nothing on the
overlay subscribes to it.
```json
{
  "triggers": ["turn_changed"],
  "turns": 1,
  "speaker_roster_id": "spk_01J8X2B1",
  "speaker_label": "Tariq Al Nour",
  "media_ts_start": 541.25,
  "media_ts_end": 632.13,
  "words": 258,
  "outcome": "held",
  "skip_reason": null,
  "detector_called": true,
  "candidates": 1,
  "dropped": [
    { "gate": "span", "reason": "quoted_not_verbatim", "technique": "straw_man",
      "summary": "Characterised as a total ban — what was said was limits above a threshold." }
  ],
  "finding_refs": [],
  "detail": ""
}
```
`outcome` ∈ `skipped` (the detector was not called; `skip_reason` says why) · `none` (the
detector returned no candidates — the commonest correct answer) · `held` (it returned some and
every one was dropped; `dropped` says by what) · `found` (at least one `rhetoric.finding` was
emitted; `finding_refs`, recorded just before this event) · `failed` (the detector call
failed, or its answer had no findings array; `detail` says which).

`skip_reason` ∈ `too_short` (under 10 words; for a turn that mixes speakers, under 10 words
from participants) · `no_eligible_speaker` (every line is from the moderator or from a voice
not bound to a participant — a technique is never attributed to nobody). A skipped turn is
recorded when the track reaches it in its queue, so it can follow a later turn's record;
`media_ts` is always the end of the speech it covers (`media_ts_end`).

`triggers` and `turns`: turns that close while an evaluation is running, or less than 20 s of
media after the last one started, wait and are evaluated together. `turns` counts them, and
`speaker_label` is then `multiple speakers` when they differ. `words` counts participants'
words only; for a skip, the words set aside. `candidates` is null when the detector was not
called or its answer was unusable.

`dropped[].gate`, in the order the track applies them: `shape` (did not parse as a finding) ·
`technique_out_of_scope` · `display_language` (the summary judges the speaker rather than
describing the mismatch) · `span` (the span gate; `reason` is its failure code:
`quoted_not_verbatim`, `referent_not_verbatim`, `quoted_event_missing`,
`referent_event_missing`, `referent_suppressed`, `referent_predates_session`,
`self_targeted`, `target_not_in_session`, `technique_out_of_scope`, `quoted_not_in_turn`,
`quoted_speaker_ineligible`, `rests_on_doubt`) · `receipts_error` · `steelman_error` (either
lens errored twice; the finding fails closed) · `receipts_rejected` (the receipts lens found
the spans show no mismatch) · `stale_attribution` (a speaker the finding rests on was
reassigned while it was being evaluated). A finding the steelman refuted is not dropped
here: it is emitted at low confidence and the policy engine's `decision` suppresses it.

**For analysis:** `skipped` costs nothing; every other outcome is one detector call, plus a
steelman and a receipts call per candidate that passed the span gate. Counting outcomes
separates a quiet detector (`none`) from gates refusing what it found (`held`, by gate) and
from a track that never reached the detector (`skipped`, by reason). A run with many
`no_eligible_speaker` skips of a `null` speaker means a participant's voice was never bound,
and that participant was never evaluated. Gish gallop is not here: it is arithmetic over aired
verdicts, with no detector call.

> **Confidence is not comparable across tracks.** Verdict confidence comes from three-lens
> panel agreement; rhetoric from adversarial lens voting after a hard span-verification
> gate; context from source credibility weighted with model relevance. A 0.85 from one
> track does not mean the same thing as a 0.85 from another. Compare within a track, not
> across.

---

## Pipeline activity

### `pipeline.stage`
Emitted by any track. Drives the on-screen research feed.
```json
{ "track": "verdict", "stage": "searching", "detail": "4 sources", "claim_ref": "evt_01J8X2K9" }
```
`stage` ∈ `detecting` · `searching` · `judging` · `done`. Informational only — no
downstream logic depends on these.

### `retrieval.returned`
Emitted by the **composition root** around each retrieval call of the verdict and context tracks
(`server/src/sources/live-blocks.ts`, `recordRetrievals`). Everything one search returned, with
what the source policy did to each result. A `verdict` carries only the survivors; this is where
the domains the policy threw away are recorded, so the Sources page can build its review queue.
```json
{ "track": "verdict", "retriever": "serper", "query": "she closed the Eastside clinic in her first year",
  "results": [
    { "url": "https://riverbend-courier.example/news/1", "domain": "riverbend-courier.example", "outcome": "kept" },
    { "url": "https://www.cable-news.example/show/2", "domain": "cable-news.example", "outcome": "blocked", "category": "cable_news_channel" },
    { "url": "https://spin.example/x", "domain": "spin.example", "outcome": "blocked", "live_block": true },
    { "url": "https://other.example/y", "domain": "other.example", "outcome": "not_kept" } ] }
```
`outcome` ∈ `kept` (among the sources the track went on to use) · `not_kept` (admitted by the
policy, then dropped by the date cutoff or the four-source cap) · `blocked` (the blocklist, or a
live block) · `off_list` (allowlist mode: not on the list). `category` is the blocklist category
of a `blocked` result; `live_block: true` marks one that only an operator's live block explains
(see `producer.source_blocked`). `query` is the claim text (verdict) or the topic (context); join
to a `verdict` by its `claim`. The native search retriever reports only the URLs it cited, and the
search tool already applied `blocked_domains` before that, so for it `blocked` lists only what
slipped past the tool. Interested / self-reported marks are applied after retrieval and appear on
the `verdict` sources, not here. A retrieval that throws records nothing. One that misses the
verdict track's per-claim deadline is recorded when it finally returns, although the track has
moved on without it; its `kept` then means "would have been kept". A record made before this event
existed (every run up to 2026-10-14) has no rejected domains at all.

### `track.error`
Emitted by any track. A pipeline failed on one item — **work was lost**, unlike
`pipeline.stage`, which is purely informational.
```json
{
  "track": "verdict",
  "stage": "searching",
  "detail": "source fetch failed after 3 attempts",
  "claim_ref": "evt_01J8X2K9",
  "consecutive": 2
}
```
`consecutive` counts back-to-back failures for that track, so escalation is visible
without reconstructing it. A rising `consecutive` followed by silence is the signature
of a dead track — note that the system deliberately never auto-kills on silence, because
a quiet stretch of debate looks identical to a dead track.

**A gap in a track's output is not visible any other way.** A session with no `verdict`
events for ten minutes could mean nothing checkable was said, or could mean the track
was failing every call. These events are what tells the two apart.

### `model.degraded`
Emitted by any component making model calls. The API is failing or rate-limiting.
```json
{ "model": "claude-sonnet-5", "kind": "rate_limit", "detail": "429 from messages API", "retry_count": 2 }
```
`kind` ∈ `rate_limit` · `error` · `timeout` · `overloaded`.

### `model.restored`
```json
{ "model": "claude-sonnet-5", "downtime_s": 12.4 }
```
Deliberately mirrors `source.degraded` / `source.restored`. Analysis that measures track
latency or output rate should segment around these windows — a stretch of degraded model
access is not comparable to a healthy one, and treating it as such will read as the
track performing badly rather than being unavailable.

---

## Decisions

Emitted by **producer controls**. These record what happened to every analysis output.

### `decision`
Emitted for **every** item the policy engine evaluates, including suppressions.
```json
{
  "target_id": "evt_01J8X2K9",
  "track": "verdict",
  "outcome": "aired",
  "confidence": 0.82,
  "thresholds": { "air": 0.75, "suppress": 0.45 },
  "auto": true,
  "decided_at_media_ts": 1841.60
}
```
`outcome` ∈ `aired` · `aired_marked` · `suppressed` · `vetoed` · `killed`.

**This is the most analytically useful event type in the log.** It is the join between
what the system produced and what the audience actually saw. `suppressed` decisions carry
the confidence that fell short, which is the raw material for tuning thresholds — and
there will be far more of them than any other non-aired outcome.

`held_ms` is how long a pre-air hold actually lasted. The hold is clamped to the time left
before the card's moment (`claim media_ts + delay + lead-in − now`), so it is at most the
default 5 s, shorter for a nearly-late item, and absent (aired immediately) for an item that
is already late.

`seen_by_audience: false` appears only on a **withdrawal** (`vetoed` / `killed`) of an item
that had cleared policy but never reached viewers: it was still waiting for the delayed
video to reach its moment, or its moment came while a slate (BRB, starting soon, recap)
covered the frame. The earlier `aired` decision for that item is then a statement about
policy, not about what viewers saw. Absent means the item had been shown (or the decision is
not a withdrawal). Items caught inside the pre-air hold never had an `aired` decision.

`aired_marked` means the item was in the uncertainty band and aired with a visible
provisional treatment.

`vetoed` with `auto: false` is an operator's veto (see `producer.vetoed`). `vetoed` with
`auto: true` is the **system withdrawing its own output** — e.g. a rhetoric finding whose
target speaker was reassigned after it aired. It carries an optional `reason` string and
has **no** `producer.vetoed` companion, because that event means a human acted.
```json
{ "target_id": "evt_01J8X2K9", "track": "rhetoric", "outcome": "vetoed", "confidence": 0.9,
  "thresholds": { "air": 0.85, "suppress": 0.60 }, "auto": true,
  "decided_at_media_ts": 1846.10,
  "reason": "rhetoric track: a speaker this finding rests on was reassigned (§4.8 rule 27)" }
```

### `producer.vetoed`
A human pulled something off air. Rare — a session with zero vetoes is the expected case.
`aired_duration_s` is seconds in front of the audience: `0` when it never was — pulled inside
the pre-air hold, or while still queued for the delayed video (see `seen_by_audience`).
```json
{
  "target_id": "evt_01J8X2K9",
  "reason_code": "verdict_wrong",
  "note": null,
  "aired_duration_s": 4.2,
  "vetoed_at_media_ts": 1846.10
}
```
`reason_code` is optional and may be null — the operator is not blocked on supplying one.
When present: `wrong_speaker` · `bad_transcription` · `claim_misread` · `evidence_weak` ·
`verdict_wrong` · `offensive` · `legal_risk` · `technical_fault` · `other`.

### `producer.threshold_changed`
```json
{ "track": "rhetoric", "from": { "air": 0.85, "suppress": 0.60 },
  "to": { "air": 0.78, "suppress": 0.55 } }
```
**Applies forward only.** To analyse a session correctly, segment it by the policy in
force at each point rather than assuming one threshold ruled the whole event.

### `producer.track_killed` · `producer.track_revived`
```json
{ "track": "rhetoric", "duration_s": 240 }
```

### `producer.killed_all`
Everything cleared from the overlay and all tracks blocked.

### `producer.feed_toggled`
```json
{ "visible": false, "wall_clock": "2026-07-30T20:31:02Z" }
```
Records whether the source video was on screen. Carries wall clock as well as `media_ts`
so a segment can be mapped back to a specific stream.

### `producer.scene_changed`
```json
{ "scene": "brb", "previous": "live", "auto": false }
```
`scene` ∈ `starting` · `live` · `brb` · `recap`: the brand slate the operator put over the
stream (`live` is no slate). `auto: true` only for the recap the system puts up when the
session ends, emitted just before `session.ended`. Analysis, the record, the ticker and the
scoreboard run in every scene; only **cards** depend on it. A card whose moment (claim
`media_ts` + delay) comes while a slate is up is not shown, and its item gets a `vetoed`
decision with `auto: true`, a `reason` beginning "withheld", and `seen_by_audience: false`
(there is no `producer.vetoed`: no person acted). A correction that comes due under a slate
waits for it to lift. The event's `media_ts` is when the change was made, which for the
audience on the broadcast delay is not the debate moment they were watching; the automatic
recap is shown to them only at its `media_ts` plus the delay. Absent from a session means
`live` throughout.

### `producer.source_blocked`
The operator's "block this domain now" on the control page. From this event on, the session treats
the domain and its subdomains as blocked: retrieval drops them, and a correction cannot cite them.
It does **not** amend `docs/source-blocklist.json`: the session's `blocklist_version` is unchanged,
and the block lasts only as long as the process.
```json
{ "domain": "spin.example", "note": "receipt on card 4", "blocklist_version": "1.2.0" }
```
`note` is the operator's optional one line, or null. `blocklist_version` is the artifact version the
block sits on top of. The Sources page lists these as proposals for the owner to confirm into the
blocklist (a normal amendment with a category, a reason and a version bump, whose changelog row
cites the block) or to discard; a discard is kept in a sidecar file beside the record
(`<run>-source-proposals.json`), never in the record. **For analysis: the policy in force after
this event is the recorded blocklist version plus every `producer.source_blocked` before it.**

---

## Audience

Emitted by the **Twitch channel** component.

### `poll.opened`
```json
{ "claim_event_id": "evt_01J8X2K9", "twitch_poll_id": "poll_abc", "duration_s": 25 }
```

### `poll.closed`
```json
{
  "claim_event_id": "evt_01J8X2K9",
  "votes": { "True": 412, "False": 155 },
  "audience_answer": "True",
  "verdict": "TRUE",
  "audience_correct": true
}
```
Polls run only on `TRUE`, `FALSE` and `MISLEADING` verdicts above a confidence floor.
`SUBSTANTIALLY TRUE` is never polled. For scoring, `MISLEADING` maps to a correct answer
of "False".

**Poll coverage is sparse by design** — Twitch permits one active poll per channel, so
most claims are never polled and candidates arriving during an active poll are dropped.
Do not treat polled claims as a representative sample.

### `audience.score`
Final tally, emitted at session end.
```json
{ "correct": 6, "total": 10, "percentage": 60.0 }
```
Excludes cancelled, vetoed, tied and zero-vote polls.

---

## Record integrity

### `record.gap_detected`
Emitted by the **session record** when a `seq` gap persists past the reorder window.
```json
{ "expected_seq": 1248, "detected_at_seq": 1251 }
```
**A gap means something aired that was never recorded.** It is a defect, not a warning. A
session log containing one of these is incomplete and any quantitative analysis of it
should say so.

---

## Notes for analysis

1. **Filter to `decision` events with `outcome: aired` or `aired_marked`** to reconstruct
   what the audience actually saw. The presence of a `verdict` event does not mean it
   aired. Then drop any item whose final decision has `seen_by_audience: false`: it cleared
   policy but was withdrawn before the delayed audience reached it.
2. **Suppressions are data, not noise.** Every below-threshold item is in the log with its
   confidence.
3. **Corrections are appended, never applied in place.** To get final attribution, replay
   `speaker.reassigned` events over the original utterances, honouring `from_media_ts`
   (see `speaker.reassigned`).
4. **Re-runs live under a distinct `session_id`** derived from the original, and never
   modify it.
5. **Audio is retained for 90 days; the log is retained indefinitely.** A session older
   than that cannot be re-transcribed, only re-analysed from its transcript.

---

## Changelog

Every change to this vocabulary goes here, dated, in the same commit as the change.

| Date | Change |
|---|---|
| 2026-07-30 | Initial vocabulary. Envelope `v: 1`. Covers all eight component PRDs. |
| 2026-07-31 | Added `track.error`, `model.degraded`, `model.restored`. Additive — envelope stays `v: 1`. The operator console could raise track-error and model-failure alerts but had no event to record them, so those conditions were visible live and absent from the export. `model.degraded`/`model.restored` mirror the existing `source.*` pair rather than introducing a second idiom. |
| 2026-07-31 | Added `source_utterance_ids` to `rhetoric.finding` (span findings only). Additive. The record replays `speaker.reassigned` corrections over verdicts by tracing `source_utterance_ids`; rhetoric findings had no equivalent path, so after a mid-event speaker correction the recap fixed attribution on verdicts and left it stale on findings. |
| 2026-07-31 | Added optional `held_ms` to `decision`. Additive. Records how long an item was held by the pre-air veto window before airing; absent means it aired immediately. The hold timer always fires regardless of whether anyone is watching, so this does not put a human in the live path — `auto` still reports whether a person actually intervened. **For analysis: a `vetoed` decision with `aired_duration_s: 0` was caught before the audience saw it; one with a positive duration was pulled off screen.** |
| 2026-07-31 | Added `verdict.corrected`. Additive. Nothing in the vocabulary could previously express "we aired FALSE and it was TRUE" — veto retracts without asserting, `speaker.reassigned` corrects attribution only. Carries `corrected_by` (`system`/`producer`), required `sources`, and both timestamps so a correction card can anchor itself to the original. Scoreboard and recap follow the corrected value. |
| 2026-07-31 | Added optional `blocklist_version` to `session.created`. Additive. `docs/source-blocklist.md`'s amendment process requires a past verdict to be judgeable against the policy that produced it, which is only possible if the version in force is in the log. |
| 2026-10-13 | Added `claim.unrated` (verdict track). Additive. The log could not say a check-worthy claim had been extracted and never rated: `pipeline.stage` carries no claim text (`claim_ref` is null until a verdict exists) and the fast pass used to drop unassessable claims silently. Also documented that `verdict.speaker_roster_id` is the speaker of `source_utterance_ids` (not the window's dominant speaker); no field changed. |
| 2026-10-13 | Added optional `reason` to `decision`. Additive. Set only on an automatic retraction (`outcome: vetoed`, `auto: true`): the system withdrew something it had aired and says why. Previously the rhetoric track's retraction went through the operator's veto path, so the record showed a person pulling the finding (`producer.vetoed`, `auto: false`) when no person had. Automatic retractions emit no `producer.vetoed`. **For analysis: count operator vetoes from `producer.vetoed` / `auto: false`; count self-corrections from `vetoed` + `auto: true`.** |
| 2026-10-13 | Added optional `snippet` to `SourceRef`. Additive. The retriever's excerpt of what the source says, where it has one. The context track writes bubble copy from it and refuses copy it does not support; before this a bubble was written from the article headline alone. Absent when only a title was retrieved. |
| 2026-10-13 | Added optional `claim_label` and `prior_check` to `verdict`, and optional `prevetted` to `context.bubble`. Additive. `claim_label` is a 3-6 word card header written by the fast pass. `prior_check` records a matching professional fact-check (publisher, their rating wording, url, review date, `stale`) so the card and log can say "Previously fact-checked by X". `prevetted` marks a bubble that rests on a dossier fact vetted before the event. Not events: the card number (`#14`) is derived, not stored — it is the order verdicts first aired (first `aired`/`aired_marked` decision by `seq`), computed identically by the overlay, the log projection and the chat claim index (`core/card-number.ts`). |
| 2026-10-13 | `source_type` gains `url`. New `source.degraded` / `source.restored` component `asr.diarization` (stale speaker bindings after an ASR reconnect). `restored` now means audio is flowing, and `utterance.media_ts_*` is continuous across an ASR reconnect (it used to restart near zero). A single ASR result containing a clean speaker change now yields several `utterance` events, and its speaker is the majority of its words rather than its first word's. Additive — envelope stays `v: 1`. |
| 2026-10-13 | Added optional `seen_by_audience` (only ever `false`) to `decision`. Additive. A card pulled or killed while still queued for the delayed video had an `aired` decision and then a veto with a positive `aired_duration_s`, so the export said viewers saw something they never did. The withdrawing decision now says so, and `producer.vetoed.aired_duration_s` is `0` for such an item. The log projection treats it as withdrawn before air. `held_ms` is now clamped to the time left before the card's moment. A confirmed speaker-label check after an ASR reconnect closes the `asr.diarization` alert with a `source.restored` and no `speaker.reassigned`. |
| 2026-10-13 | Added `producer.scene_changed` (`starting`/`live`/`brb`/`recap`, `previous`, `auto`). Additive. The streamer's brand slates were a visual state with no record, so a stretch where the audience saw a slate instead of the debate was invisible in the export. Cards withheld under a slate are recorded as `seen_by_audience: false` withdrawals. |
| 2026-10-13 | `SourceRef` gains optional `self_reported` and `interested` (verdict track). `claim.unrated.reason` gains `only_self_reported` and `only_interested`. `panel.outcome` rule changed: TRUE and SUBSTANTIALLY TRUE count as one judgment (see `verdict`). Additive; no field removed. First real debate: three of eight receipts rested on the claimant's own words, and 6 of 8 verdicts were `split`, three only because of TRUE against SUBSTANTIALLY TRUE. |
| 2026-10-13 | `session.created` gains optional `source_policy` (`mode`, `allowlist_version`, `allowlist_status`, `allowed_domains`, `interested_domains`). `SourceRef` gains optional `tier` (allowlist mode). `claim.unrated.reason` gains `off_allowlist`. Additive. Approved-sources mode: `docs/source-allowlist.json` (a DRAFT seed, not approved), selected with `--source-policy allowlist`; the default is unchanged. |
| 2026-10-13 | `claim.unrated.reason` gains `doubtful_transcript`. Additive. A claim whose key number or name sits in a low-confidence transcript span is dropped before retrieval and recorded as unrated rather than rated on a possibly mis-heard figure. Also clarified: `no_evidence` includes a retrieval that missed its deadline, and `duplicate` is rarer now that the fast pass sees which lines are new. No payload field changed. |
| 2026-10-14 | Added `retrieval.returned` and `producer.source_blocked`. Additive. A `verdict` records only the sources that survived the policy, so which domains the policy rejected, and why, was not in the record; the Sources page's review queue needs it. `producer.source_blocked` is the operator's live block of a domain for the rest of a session, which the record must show because the policy in force changes at that moment without a blocklist version change. |
| 2026-10-13 | `claim.unrated.reason` gains `number_not_contradicted`. `SourceRef` gains optional `quote_is_title` (the receipt `quote` is the source's headline, not body text) and `title_self_reported` (the title only reports the claimant, so it was not quotable). Additive. The rating definitions are now stated in this document ("What the ratings mean"). Fifth run: an understated tally was rated FALSE; two lenses cited a fact-check's headline and lost the receipt. |
| 2026-10-14 | `SourceRef` gains optional `title_disputes_claimant` (the headline reports the claimant's assertion as false or disputed; quotable, never with `title_self_reported`). `verdict` gains optional `unsupported_part` (a part of the claim a lens voting for the verdict said no source establishes; `confidence` capped at 0.70). `SourceRef.quote` is now stored in whole words (no partial word at either end). Additive. Sixth run: a headline saying "<Name> Falsely Claims ..." was treated as the claimant's own word; two receipts were stored ending mid-word; a two-part claim aired at 0.92 with half of it unsupported. |
| 2026-10-14 | Added `context.considered` (context track). Additive. One per detection pass: what it read, and the bubble it emitted or the gate that held it and why. The sixth real run aired no context bubble and its record could not say whether the gates held every pass or the track was dead; the track's holds were console-only. A new event rather than `pipeline.stage` because that one drives the on-air research feed. |
| 2026-10-14 | Added `rhetoric.considered` (rhetoric track). Additive. One per turn the track acts on: what triggered it, whether the detector was called, how many candidates it returned, and the gate that dropped each one (or the findings it emitted). Runs six and seven produced no rhetoric finding and their records could not say whether the track evaluated anything; an empty detector answer and a receipts-lens rejection left no trace at all. Not `pipeline.stage`, which drives the on-air research feed. |
| 2026-10-14 | `speaker.reassigned` gains optional `from_media_ts`; `utterance.speaker` gains optional `basis`; added `claim.speaker_unconfirmed`. Additive. One diarization id covered a voice-over and then a candidate on a real run, and a correction moved the whole id, so the voice-over's line was credited to the candidate. A correction now covers its id from `from_media_ts` on (absent: the whole id, as every older record). `basis` says what each line's name rested on; `claim.speaker_unconfirmed` marks a claim whose named speaker rested on speaking order alone. Nothing about what airs changed. |
| 2026-10-14 | `producer.vetoed.aired_duration_s` now counts from when the card actually appeared. No shape change. With a broadcast delay a card cleared by policy waits for the audience to reach its claim (`anchor + delay + lead_in`, media time); the figure used to count from clearance and so included that wait (a card cleared at 20 s, shown at 45 s and pulled at 48 s read 28 s instead of 3 s). A card cleared after its moment has passed still counts from clearance. Exports from earlier runs with a delay overstate this field. |
| 2026-10-14 | No event change. The log projection (log page API) gains `source_policy` (`mode`, `allowlist_version`, `allowlist_status`, from `session.created`, without the domain lists; null when not recorded), and the methodology data gains `allowlist` and `session_source_policy`, so the methodology page can say whether the event ran under the draft allowlist. The log server serves `docs/source-allowlist.{md,json}` beside the blocklist files. |
| 2026-10-14 | `claim.unrated.reason` gains `thin_evidence` (the evidence bar: two independent quoted sources, or one strong one). `prior_check` is set only from a review that names the speaker. `self_reported` now also marks an interview with the claimant. Additive. Run six, graded: five of six verdicts aired on one independent quoted source, all at 0.92; replayed under the bar, only one would have aired. |
| 2026-10-14 | No field change. A `verdict` can now carry up to four sources with a `quote`: each panel lens may cite up to three sources instead of one, and the agreeing lenses' citations are combined (one per source, publisher and passage). Before this, three lenses agreeing on one best source gave a verdict a single receipt, and the evidence bar left claims that two outlets corroborate unrated. |
| 2026-10-14 | Added `speaker.confirmed`; `speaker.reassigned` gains optional `displaced` (the guessed second half of a system swap). Additive. Owner's decision: a card whose speaker rests on speaking order alone airs on time with no name, the scoreboard credits no one with it, and it is named in place when a cue or the producer confirms the voice. The producer's assignment on the control page now chooses where it starts ("this voice's stretch" or "from now", carried as `from_media_ts`), and assigning a voice to the name it already has is a confirmation, not a reassignment. |
| 2026-12-29 | No field change. `speaker.reassigned.basis` can now be `moderator_address`: a voice with no name is named after the moderator hands it the floor twice by one name. Before this, an address never moved a binding. |
| 2026-12-29 | `source_type` gains `stdin`. Additive. |
