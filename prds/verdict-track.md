# PRD — Verdict Track *(modification)*

**Status:** Ready for build
**Depends on:** Live event feed · Session record · Producer controls
**Blocks:** Broadcast overlay · Twitch channel · Rhetoric track (gish gallop input)

Read `CLAUDE.md` first.

**This is a modification, not a new build.** The working implementation is
`realtime-factcheck/src/background/service-worker-ex.js`. Read it before writing
anything. Most of the pipeline ports with small changes; the parts that change, change
for stated reasons; and some existing behavior is deliberately removed.

---

## 1. Purpose

Answer "is that true?" — detect check-worthy factual claims from the transcript, evaluate
them against retrieved evidence, and emit sourced verdicts with a confidence score the
policy engine can route on.

This is the component the original extension was built around and it remains the core of
the product. The changes are: it now consumes a bus instead of Chrome messages, it uses
structured outputs instead of regex JSON extraction, and the single grounded pass becomes
a three-lens verification panel.

---

## 2. What ports unchanged

Take these from `service-worker-ex.js` as-is. They are tuned, debugged, and correct.

| Element | Notes |
|---|---|
| `BLOCKED_DOMAINS` | ~110 domains. Moves to a versioned public file — see §4.6. |
| `resolveDismissivePronouns()` | Rewrites "coming from someone who…" to a name before the model sees it. Genuinely useful and hard-won. |
| Rolling window mechanics | `WINDOW_SIZE = 4`, `WINDOW_KEEP = 15`, flush-on-speaker-change. |
| Source filtering | Top 4 organic after blocklist, plus answerBox and knowledgeGraph, ordered by quality. |
| Date cutoff | Sources published more than a year after the event date are dropped. |
| Verdict vocabulary | The five values. `UNVERIFIABLE` filtered before display. |

---

## 3. What changes

### 3.1 Input — bus, not Chrome messages

1. Consumes `utterance` and `turn.changed` events from the bus instead of
   `TRANSCRIPT_RESULT` messages.
2. Utterances with `suppressed: true` are skipped entirely. Evaluating a claim built on
   mis-transcribed numbers is the worst failure this system has.
3. Windowing stays in this track. The feed emits atomic utterances by design.

### 3.2 Structured outputs — delete `parseArray()`

4. **Delete `parseArray()`.** It does `indexOf('[')` / `lastIndexOf(']')` and a bare
   `try/catch` returning `[]` on failure — meaning a malformed response is
   indistinguishable from "no claims found".
5. Replace with `output_config: {format: {type: "json_schema", schema}}` on every call.
6. A schema violation is a logged defect, never a silent empty result.

### 3.3 Verification panel replaces the single grounded pass

7. `groundAndUpdate()` currently makes one Sonnet call per claim. Replace with **three
   parallel calls**, each with a distinct lens:

| Lens | Question | Disposition |
|---|---|---|
| `refute` | Can the fast verdict be defeated with this evidence? | **Adversarial** — tries to overturn |
| `sourcing` | Does the cited evidence actually support this verdict? | Checks evidence, not conclusion |
| `framing` | Is this technically accurate but misleading in context? | Looks for the gap between literal and honest |

8. All three run concurrently. Wall-clock is the slowest lens, not the sum.
9. The `framing` lens is why `MISLEADING` survives as a verdict value — it is the only
   lens positioned to distinguish "false" from "true but constructed to deceive".

### 3.4 Panel outcome and confidence

10. Panel outcome maps to the card states from the architecture:

| Agreement | Outcome | Confidence |
|---|---|---|
| All three agree with the fast verdict | `unanimous` | 0.92 |
| Two of three agree | `split` | 0.70 |
| All three reject the fast verdict, converging on another | `overturned` | 0.85 |
| No convergence | — | Drop the claim |

10a. **What counts as agreement.** TRUE and SUBSTANTIALLY TRUE are one judgment: lenses
    voting TRUE / TRUE / SUBSTANTIALLY TRUE are `unanimous`, and the verdict that airs is the
    more conservative of the two (SUBSTANTIALLY TRUE). FALSE and MISLEADING are different
    assertions and are not merged; UNVERIFIABLE is not agreement with a definite verdict.
    (First real debate: 6 of 8 verdicts were `split`, three of them only because of this.)
11. `split` **airs, and shows the disagreement.** A contested claim presented as contested
    is more honest than one presented as settled, and it is the most interesting thing
    this system can put on screen.
12. Confidence values are initial; tuning against fixtures is an acceptance criterion.

*Rationale: panel agreement is a far better confidence signal than model self-report,
which is weakly calibrated. Three independent judgments produce a number that means
something.*

### 3.5 Delete the inversion heuristic

13. **Delete the `isInversion` string matching.** The current code drops a card when the
    grounded explanation contains `'transcript shows'`, `'inverted'`, `'not himself'`,
    `'not harris'`, or `'not trump'` — hardcoded participant names in a general-purpose
    filter, matching on prose that may appear for entirely unrelated reasons.
14. The failure it was patching — wrong speaker attribution — is now handled properly:
    speakers come from the roster via diarization binding, not from model inference.

### 3.6 Speaker attribution comes from the roster

15. Take `speaker_roster_id` from the utterance. **Do not ask the model to infer who
    spoke.**
16. Delete the speaker-legend prompt scaffolding that instructs the model to identify
    speakers from first-person language and policy positions. That was compensating for
    the absence of reliable diarization, which the feed now provides.
17. Keep speaker context *in* the prompt — knowing who is speaking improves claim
    interpretation — but as a given fact, not a question.

### 3.7 Dedup moves out

18. **Delete `recentClaims`, `normalizeClaimKey()`, and `isDuplicate()`** from this
    component. Call `checkDuplicate()` on the session record instead.
19. The logic is unchanged and specced in `prds/session-record.md` §4.5. The move is so
    the index survives a restart, which the in-memory `Map` does not.

### 3.8 Retrieval

20. Keep the current Serper path initially — it works and the filtering is tuned.
21. **Evaluate replacing it with the native `web_search_20260209` tool on the panel
    calls.** It supports `blocked_domains`, so the blocklist survives intact, and it
    removes a vendor, an API key and a proxy endpoint. It is available on Sonnet 5 but
    **not** on Haiku 4.5, so the fast pass keeps whatever the grounded path uses or goes
    without.
22. Whichever path is used, there is **one retrieval implementation**. The context track
    reuses it rather than building a second.

---

## 4. What is removed

### 4.1 Lexical features and speaker conviction

**Delete `HEDGING_WORDS`, `CERTAINTY_WORDS`, `FILLER_WORDS`, `EMOTIONAL_WORDS`,
`EXCLUSIVE_WORDS`, `FP_SINGULAR`, `extractLexical()`, `buildLexicalSummary()`, the
`windowLexical` accumulator, and every `lexical` field on the verdict payload.** Also
delete `src/content/lexical-features.js`, which is already dead code.

This removes existing, shipped functionality, so the reasoning matters:

1. **It is not on the agreed feature list.** None of the nineteen features cover speaker
   conviction or delivery analysis.
2. **The construct is weak.** Word-frequency counts as a proxy for a speaker's commitment
   to a statement is a heuristic with no validation behind it. The repo contains two
   drifted implementations with different word lists and different maths, which is what
   unvalidated code looks like.
3. **It conflicts with a settled principle.** The rhetoric track is explicitly barred from
   inferring intent — findings describe patterns, never mental states. "Speaker
   conviction: LOW" is exactly the inference we ruled out, and it would be unsourced.
4. **It is broadcast risk for no benefit.** An unsourced characterisation of how confident
   a named person sounded is the kind of thing that gets a fact-checking channel accused
   of editorialising, and it adds nothing a viewer can act on.

If delivery analysis is wanted later it should return as its own PRD with a validation
plan, not as a vestige.

### 4.2 Multi-language prompt scaffolding

Keep language as a parameter; delete the runtime prompt construction that injects
`LANGUAGE — MANDATORY` blocks. English only in v1 per `CLAUDE.md`.

### 4.3 The pending-card lifecycle

The 90-second pending expiry and `pendingCards` bookkeeping in `overlay.js` were needed
because the fast verdict aired before the grounded pass finished. Under the new model the
panel completes before anything airs — see §5.

---

## 5. Behavior

### 5.1 Two passes, one airing

1. Fast pass (Haiku) extracts claims and assigns a provisional verdict.
2. The panel (three Sonnet lenses) runs on each surviving claim.
3. **Only the panel result airs.** The fast pass is an internal filter, not an output.

*This is the significant behavioral change from the extension, which aired a pending card
immediately and swapped it when the grounded verdict landed. That existed because the
extension had no delay to work with. The 45s broadcast delay gives us the room to get it
right before anything is shown — no pending cards, no swapping verdicts on screen, no
90-second unverified fallback.*

### 5.2 Pipeline

4. On every fourth finalized utterance, or on speaker change with at least two buffered,
   assemble the window.
5. Apply `resolveDismissivePronouns()` using roster names.
6. Fast pass returns candidate claims with provisional verdicts.
7. Drop `UNVERIFIABLE` and anything failing `checkDuplicate()`.
8. Retrieve evidence per surviving claim, in parallel.
9. Run the three panel lenses per claim, in parallel.
10. Compute outcome and confidence per §3.4.
11. Emit to the policy engine.

### 5.3 Emission

```json
{
  "claim": "inflation peaked at 9.1 percent in 2022",
  "verdict": "TRUE",
  "explanation": "BLS data shows CPI peaked at 9.1% year-over-year in June 2022.",
  "speaker_roster_id": "spk_01J8X2B1",
  "source_utterance_ids": ["evt_01J8X2K9"],
  "media_ts": 1834.22,
  "sources": [ { "url": "...", "title": "...", "publisher": "...", "bias_rating": "left-center" } ],
  "panel": {
    "outcome": "unanimous",
    "lens_verdicts": { "refute": "TRUE", "sourcing": "TRUE", "framing": "TRUE" }
  },
  "confidence": 0.92,
  "confidence_label": "HIGH"
}
```

### 5.4 The blocklist as a public artifact

12. Move `BLOCKED_DOMAINS` out of source and into a versioned file with stated inclusion
    criteria per category, published alongside the project.
13. Changes are reviewed and dated. Per `CLAUDE.md` non-negotiable 3, this is an
    editorial position, not a constant.

---

## 6. Edge cases

| Condition | Behavior |
|---|---|
| Fast pass returns no claims | Normal and frequent. Emit nothing. |
| Fast pass returns malformed output | Logged defect. Emit nothing. Never silently empty. |
| Search returns nothing for a claim | Run the panel on the fast verdict alone; cap confidence at 0.60. |
| One lens errors | Score on the remaining two. Two errors, drop the claim. |
| Lenses converge on a verdict none of them started with | `overturned`. Air the converged verdict. |
| Panel converges on `UNVERIFIABLE` | Drop. It never airs. |
| Claim spans two speakers | Attribute to the dominant speaker in the window, as the extension does today. |
| Speaker unbound at evaluation time | Emit with a null roster id. A later `speaker.reassigned` attributes it retroactively. |
| Window flushes with one utterance | Skip. Not enough context. |
| Same claim repeated by the other speaker | Not a duplicate — dedup is per session but attribution differs. Evaluate it. |

---

## 7. Constraints

### Latency

| Stage | Budget |
|---|---|
| Window assembly | ≤ 50 ms |
| Fast pass (Haiku) | ≤ 3 s |
| Retrieval, parallel per claim | ≤ 6 s |
| Panel, three lenses parallel | ≤ 8 s |
| **Total, window close to emission** | **≤ 17 s** |

Plus the feed's 3.5 s, that's ~21 s from utterance to verdict — comfortably inside the
45 s delay, with room for the Twitch scheduler to place a poll.

### Cost

Roughly $6–8 per event hour with the three-lens panel, against ~$2.50 for the single
grounded pass. The panel roughly triples the grounded cost and is the largest line item
in the system. Prompt-cache the lens system prompts; Sonnet 5's minimum cacheable prefix
is 1024 tokens.

### Models

| Use | Model | Notes |
|---|---|---|
| Fast pass | `claude-haiku-4-5-20251001` | `temperature: 0`, structured output |
| Panel lenses | `claude-sonnet-5` | `effort: "medium"`, **no `temperature`** — Sonnet 5 rejects it |

---

## 8. Acceptance

1. A fixture debate produces verdicts with sources, attributed from the roster rather
   than inferred.
2. **`parseArray()` is gone**, and a deliberately malformed model response produces a
   logged defect rather than an empty array.
3. The three lenses run concurrently — measured wall-clock is close to the slowest, not
   the sum.
4. A claim where the fast pass says TRUE and the evidence says FALSE produces
   `overturned`, and the aired verdict is FALSE.
5. A genuinely contested claim produces `split` and airs showing the disagreement.
6. Confidence tracks panel agreement, and the values in §3.4 are tuned against fixtures.
7. **No pending cards exist.** Nothing airs before its panel completes.
8. `checkDuplicate()` is called on the session record; no local dedup state remains.
9. **Every lexical-feature symbol is gone** from the codebase, including
   `lexical-features.js`.
10. **The `isInversion` string matching is gone**, along with the hardcoded participant
    names.
11. The blocklist lives in a versioned file with documented criteria, and the pipeline
    reads it from there.
12. A `speaker.reassigned` correction re-attributes verdicts already aired.
13. Measured cost per event hour is within 25% of estimate, with non-zero cache reads.

### Fixtures required

- **A claim set with known ground truth** — 50+ claims from recorded debates with
  verified verdicts, for measuring accuracy and tuning panel confidence.
- **A contested set** — claims where informed people genuinely disagree, for verifying
  `split` fires rather than false certainty.
- **An inversion set** — claims where the fast pass is reliably wrong, for verifying
  `overturned`.
- **A malformed-response fixture** for the structured-output failure path.
