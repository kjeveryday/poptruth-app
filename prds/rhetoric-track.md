# PRD — Rhetoric Track

**Status:** Ready for build
**Depends on:** Live event feed · Verdict track (gish gallop input) · Producer controls · Session record
**Blocks:** Broadcast overlay

Read `CLAUDE.md` first.

---

## 1. Purpose

Answer the question "is that an honest argument?" — separately and independently from
whether the underlying claim is true.

The track detects three rhetorical techniques and emits findings with verifiable
receipts. It is the highest-risk output in the system: a wrong FALSE verdict is an
embarrassing factual error, but a wrong STRAW MAN is a broadcast accusation about how
someone is arguing. It is specced accordingly — narrow scope, hard evidence
requirements, adversarial verification, and the highest air threshold of any track.

### What this track does not claim

**It detects patterns, not intent.** We cannot know whether a speaker meant to distort
their opponent's position or simply misremembered it. A finding says *this
characterisation does not match what was actually said* — which is checkable — never
*this person is arguing dishonestly*, which is mind-reading.

This is a display constraint, not just a philosophical one. On-screen language must stay
on the verifiable side of that line, and §4.7 specifies it.

---

## 2. Scope

### In scope

- Detection of exactly three techniques: **straw man**, **whataboutism**, **gish gallop**
- Full-session transcript memory
- Receipts: verbatim spans anchored to specific events
- Multi-lens adversarial verification and confidence scoring
- The gish gallop meter, computed from verdict track output
- Emitting findings to the policy engine

### Explicitly out of scope

- **Any other technique.** No ad hominem, no false dilemma, no moving the goalposts. Each
  addition needs its own eval set and its own measured precision. Three is what we can
  validate.
- **Judging whether an argument is correct.** That is the verdict track.
- **Scoring debate performance** or declaring a winner.
- **Inferring intent, dishonesty, or bad faith as a mental state.**
- **Detecting techniques used against people not in the session.** A straw man of an
  absent third party has no referent to check against.

---

## 3. Interfaces

### 3.1 Inputs

| Source | Used for |
|---|---|
| `utterance` events | Transcript accumulation and technique detection |
| `turn.changed` events | Evaluation trigger |
| `speaker.reassigned` events | Re-attributing findings when a binding is corrected |
| Verdict track findings | Gish gallop rate and accuracy inputs |

Utterances with `suppressed: true` are excluded from the transcript. Detecting a straw
man against a mis-transcribed span produces a finding about words nobody said.

### 3.2 Finding shape

```json
{
  "technique": "straw_man",
  "speaker_roster_id": "spk_01J8X2B1",
  "target_roster_id": "spk_01J8X2C2",
  "summary": "Characterised the opponent's position as a total ban, which does not match what they said.",
  "quoted_span": {
    "event_id": "evt_01J8X2K9",
    "text": "so you want to ban it outright",
    "media_ts": 1834.22
  },
  "referent_span": {
    "event_id": "evt_01J8X1A4",
    "text": "I'd support restrictions above a certain threshold",
    "media_ts": 1102.85
  },
  "confidence": 0.88,
  "confidence_label": "HIGH",
  "lens_votes": { "detector": true, "steelman": false, "receipts": true }
}
```

| Field | Notes |
|---|---|
| `quoted_span` | The utterance constituting the technique. **Required.** |
| `referent_span` | What was actually said. **Required for straw man and whataboutism.** |
| `target_roster_id` | Who the technique was used against. Null when not identifiable. |
| `lens_votes` | Per-lens outcome, for later analysis of which lens catches what. |

Both spans must be **verbatim substrings** of their referenced events. This is verified
mechanically, not trusted.

### 3.3 Gish gallop finding

Structurally different — computed, not detected, and carries no spans.

```json
{
  "technique": "gish_gallop",
  "speaker_roster_id": "spk_01J8X2B1",
  "claims_per_minute": 4.2,
  "unsupported_ratio": 0.61,
  "window_s": 180,
  "confidence": 0.91,
  "confidence_label": "HIGH"
}
```

### 3.4 Output

Findings go to the policy engine (`prds/producer-controls.md`), which routes them on the
rhetoric track's thresholds — the highest in the system at `air_threshold: 0.85`,
`suppress_threshold: 0.60`.

---

## 4. Behavior

### 4.1 Transcript memory

1. Maintain the full session transcript in context. Do not window, summarise, or truncate.
2. The transcript is an append-only prefix, which is exactly the shape prompt caching
   wants. **Caching is mandatory, not an optimisation** — see §6.
3. Each utterance is tagged with its `event_id` and `media_ts` so findings can anchor to
   specific events rather than to text.

### 4.2 Trigger

4. Evaluation fires on `turn.changed` — a completed turn is evaluated against the full
   preceding transcript. Straw man and whataboutism are things one speaker does to
   another, so the turn transition is the semantically correct unit.
5. A turn exceeding **120 seconds** without a speaker change is evaluated anyway, so a
   long monologue is not invisible.
6. Turns shorter than **10 words** are skipped. There is not enough there to distort
   anything.

### 4.3 Detection and verification

Three lenses run **in parallel** on each triggered turn. All three are single structured
calls. No agent loops.

| Lens | Question it answers | Disposition |
|---|---|---|
| `detector` | Does this turn contain one of the three techniques? | Looks for it |
| `steelman` | Is there a charitable reading where this characterisation is fair? | **Actively tries to refute the finding** |
| `receipts` | Do the cited spans genuinely support the claim of distortion? | Checks the evidence, not the conclusion |

7. The detector runs first and produces candidate findings. If it produces none, the
   other lenses are not run.
8. Steelman and receipts run in parallel against each candidate.
9. The steelman lens is prompted adversarially — its job is to defeat the finding, not to
   confirm it. A finding that survives a genuine attempt at a charitable reading is worth
   airing; one that only survives three agreeable readers is not.

### 4.4 Span verification — a hard gate

10. Before any lens result is scored, verify both spans are verbatim substrings of the
    events they reference.
11. **A finding whose spans do not verify is discarded outright**, regardless of lens
    votes. It is not scored low — it is dropped.
12. Verification failures are logged as defects. A model hallucinating quotes is a signal
    the prompt needs work, not routine noise to absorb.

*Rationale: this is the one part of the pipeline with an objective, cheap, mechanical
truth check available. A quote either appears in the transcript or it doesn't. Using that
as a gate rather than as one vote among three means the most catastrophic failure mode —
airing an accusation supported by a fabricated quote — is structurally impossible.*

### 4.5 Confidence

13. Confidence is computed from lens agreement, after span verification passes.
14. Base score by agreement:

| Lens outcome | Confidence |
|---|---|
| Detector yes, steelman fails to refute, receipts pass | 0.90 |
| Detector yes, steelman refutes, receipts pass | 0.55 |
| Detector yes, receipts pass, steelman errored | 0.70 |
| Any lens errors twice | Drop the finding |

15. `confidence_label` derives from the score: ≥0.80 `HIGH`, ≥0.55 `MEDIUM`, else `LOW`.
16. These mappings are initial values. Tuning them against the eval set is an acceptance
    criterion, not a follow-up.

### 4.6 Gish gallop meter

17. Computed continuously from verdict track output. **No model call.**
18. Over a rolling **180-second** media-time window, per speaker, compute:
    - `claims_per_minute` — checked claims attributed to that speaker
    - `unsupported_ratio` — share of those verdicts that are `FALSE` or `MISLEADING`
19. A finding fires when **both** exceed threshold: `claims_per_minute >= 3.0` **and**
    `unsupported_ratio >= 0.5`.
20. Both conditions are required. A high claim rate alone is an energetic speaker, not a
    gish gallop — the technique specifically means flooding with claims that do not hold
    up, and rate without the accuracy signal would flag anyone who talks fast.
21. Once fired for a speaker, suppress further gish gallop findings for that speaker for
    **300 seconds**. It is a sustained pattern, not a repeating event.
22. Confidence scales with margin above both thresholds, capped at 0.95.

### 4.7 Display language

23. Findings must be phrased as observations about the mismatch, not conclusions about
    the speaker.

| Do | Don't |
|---|---|
| "Characterised as a total ban — what was said was restrictions above a threshold" | "Straw-manned their opponent" |
| "Responded to a question about X by raising Y" | "Deflected with whataboutism" |
| "12 claims in 3 minutes, 7 not supported" | "Gish galloping" |

24. The technique name may appear as a label. The **body text must describe what
    happened**, with both quotes shown, so the audience can judge for themselves.
25. Every aired finding shows both spans. A rhetoric finding without visible receipts must
    never air.

### 4.8 Corrections

26. On `speaker.reassigned`, re-attribute affected findings and re-broadcast.
27. A reassignment that changes who a technique was used *against* invalidates the
    finding — retract it rather than re-attributing, since the referent may no longer
    apply.

---

## 5. Edge cases

| Condition | Behavior |
|---|---|
| Referent span is from a suppressed utterance | Discard. Cannot build a finding on text we don't trust. |
| Referent span predates the session | Discard. Only in-session statements have a verifiable referent. |
| Speaker straw-mans themselves | Discard. Not a technique against anyone. |
| Technique targets a person not in the session | Discard — out of scope, no referent to check. |
| Two techniques in one turn | Emit both as separate findings. |
| Detector returns a technique outside the three | Discard, log a defect. The prompt is leaking scope. |
| Same straw man repeated later in the event | Emit again. Repetition is meaningful here, unlike a repeated factual claim. |
| Turn boundary fires with no verdict data yet | Detection proceeds. Only gish gallop depends on verdicts. |
| Verdict track is dead | Straw man and whataboutism continue. Gish gallop goes quiet. |
| Transcript exceeds the context window | Should not occur within a single event. Log loudly and fall back to the most recent 200k tokens. |
| Speaker has fewer than 3 claims in the window | No gish gallop finding. The rate is not meaningful. |

---

## 6. Constraints

### Latency

| Stage | Budget |
|---|---|
| Detector lens | ≤ 6 s |
| Steelman + receipts, parallel | ≤ 6 s |
| Span verification | ≤ 50 ms |
| **Total, turn end to finding emitted** | **≤ 13 s** |

Comfortably inside the 45s broadcast delay. This track is deliberately slower than the
verdict track — it is analysing minutes of context, and being right matters more than
being first.

### Cost — prompt caching is load-bearing

Full-transcript context across three lenses per turn, on a 90-minute event:

| | Cost per event hour |
|---|---|
| Without prompt caching | **~$16** |
| With prompt caching | **~$2** |

Caching is therefore a **hard requirement**, not a tuning opportunity. The transcript
prefix is stable and append-only, so place the cache breakpoint at the end of the
transcript and keep everything volatile — the current turn, the lens instruction — after
it.

Sonnet 5's minimum cacheable prefix is 1024 tokens, which the transcript exceeds within
the first minutes. Verify with `usage.cache_read_input_tokens`; a zero there means a
silent invalidator is in the prefix and the track is costing eight times what it should.

### Models

| Use | Model | Notes |
|---|---|---|
| All three lenses | `claude-sonnet-5` | `effort: "medium"`, tunable |

Do not send `temperature` — Sonnet 5 rejects non-default sampling parameters. All three
lenses use `output_config.format` with a strict schema.

---

## 7. Model interaction

### 7.1 Detector lens

Input: full transcript with event ids, the turn under evaluation, roster.

```json
{
  "type": "object",
  "properties": {
    "findings": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "technique":         { "type": "string", "enum": ["straw_man", "whataboutism"] },
          "target_roster_id":  { "type": "string" },
          "summary":           { "type": "string" },
          "quoted_event_id":   { "type": "string" },
          "quoted_text":       { "type": "string" },
          "referent_event_id": { "type": "string" },
          "referent_text":     { "type": "string" },
          "self_confidence":   { "type": "string", "enum": ["HIGH", "MEDIUM", "LOW"] }
        },
        "required": ["technique", "summary", "quoted_event_id", "quoted_text",
                     "referent_event_id", "referent_text", "self_confidence"],
        "additionalProperties": false
      }
    }
  },
  "required": ["findings"],
  "additionalProperties": false
}
```

Prompt must state: quote verbatim, never paraphrase; if no exact referent exists in the
transcript, return no finding; an empty array is a correct and common answer.

### 7.2 Steelman lens

Input: the candidate finding plus full transcript.

Prompted adversarially — *"Find the most charitable reading under which this
characterisation is fair. Default to refuted if a reasonable one exists."*

```json
{
  "type": "object",
  "properties": {
    "refuted":            { "type": "boolean" },
    "charitable_reading": { "type": "string" },
    "reasoning":          { "type": "string" }
  },
  "required": ["refuted", "charitable_reading", "reasoning"],
  "additionalProperties": false
}
```

### 7.3 Receipts lens

Input: the two spans and their surrounding context only — **not** the detector's
conclusion, so it cannot anchor on it.

```json
{
  "type": "object",
  "properties": {
    "spans_support_claim": { "type": "boolean" },
    "reasoning":           { "type": "string" }
  },
  "required": ["spans_support_claim", "reasoning"],
  "additionalProperties": false
}
```

---

## 8. Acceptance

1. A known straw man in a fixture debate is detected, with both spans verbatim-verifying
   against their events.
2. A finding with a fabricated referent quote is **discarded at the verification gate**,
   not merely scored low.
3. The steelman lens demonstrably refutes at least some detector findings on the eval set.
   A steelman that never refutes anything is not adversarial and is misconfigured.
4. Measured precision on the eval set is reported per technique, not in aggregate.
5. Confidence mappings in 4.5 are tuned against the eval set before first broadcast.
6. Gish gallop fires only when both rate and unsupported-ratio thresholds are exceeded,
   and does not fire for a fast speaker whose claims check out.
7. Gish gallop is suppressed for 300 s after firing for the same speaker.
8. **`cache_read_input_tokens` is non-zero on every lens call after the first**, and
   measured cost per event hour is within 25% of the cached estimate.
9. Total latency from turn end to emitted finding is within 13 s at p95.
10. A `speaker.reassigned` correction re-attributes findings, and one that changes the
    target retracts them.
11. Aired findings display both spans. A finding cannot reach the overlay without them.
12. **Per-speaker finding counts are logged and reviewed for skew.** A detector firing
    several times more often on one participant is either a real asymmetry or a lean in
    the prompt — and we need to know which before it airs.

### Fixtures required

- **A hand-labelled eval set** — at least 40 turns per technique, drawn from recorded
  debates, labelled by two people independently with disagreements resolved. This is the
  long pole; start it early.
- **Negative examples** — turns that superficially resemble a technique but are fair
  characterisations. Precision matters more than recall here and negatives are what
  measure it.
- **A fabricated-quote fixture** — a finding with a plausible but non-existent referent,
  for verifying the span gate.
- **A fast-but-accurate speaker fixture** — high claim rate, low unsupported ratio, to
  confirm gish gallop does not fire.
