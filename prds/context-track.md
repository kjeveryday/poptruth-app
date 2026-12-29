# PRD — Context Track

**Status:** Ready for build
**Depends on:** Live event feed · Producer controls · Session record · Verdict track (shared retrieval)
**Blocks:** Broadcast overlay

Read `CLAUDE.md` first.

---

## 1. Purpose

Answer the question "what should the audience know about this topic or person right now?"

The track watches the discussion for subject and entity shifts, retrieves a relevant
sourced fact, and surfaces it as a pop-up bubble. It runs on its own slow loop with **no
dependency on any claim being detected or any verdict landing** — which is the point.
Most of any debate is spent on stretches where nothing check-worthy is said, and this is
what fills them.

Two kinds of fact are in scope:

| Kind | Example | Balanced? |
|---|---|---|
| **Topic context** | "The bill passed the Senate 68–32 in 2021." | No — it's about a subject, not a person |
| **Record context** | "Voted against this measure three times since 2019." | **Yes — see §4.6** |

Record context is factual and sourced, and it is unavoidably pointed. That is a
deliberate editorial choice, and it carries an obligation the neutral kind does not.

---

## 2. Scope

### In scope

- Topic and entity detection from the transcript
- Retrieval of sourced facts, reusing the verdict track's search infrastructure
- Selection and writing of bubble copy
- Screen-occupancy throttling
- Per-speaker balance enforcement on record context
- Repetition avoidance within a session
- Confidence scoring from source quality and relevance

### Explicitly out of scope

- **Fact-checking anything said.** If a bubble would contradict a live statement, that is
  the verdict track's job. This track provides background; it does not adjudicate.
- **Unsourced facts.** Parametric model knowledge never reaches the screen. Every bubble
  carries provenance.
- **Rhetorical analysis.** Not this track.
- **Pre-event research or briefing.** Cut from scope. Retrieval is live, during the event.
- **Facts about people not in the session.** No roster entry, no record context.
- **Predictions, characterisations, or evaluative claims.** Documented facts only.

---

## 3. Interfaces

### 3.1 Inputs

| Source | Used for |
|---|---|
| `utterance` events | Topic and entity detection |
| Decision events from the policy engine | Screen-occupancy signal (§4.3) |
| `speaker.reassigned` events | Re-attributing record context |

Suppressed utterances are excluded from topic detection.

### 3.2 Bubble shape

```json
{
  "kind": "record_context",
  "subject_roster_id": "spk_01J8X2B1",
  "topic": "federal minimum wage",
  "headline": "Voted against the 2021 increase",
  "detail": "One of 42 senators opposing the Raise the Wage Act in March 2021.",
  "source": {
    "url": "https://www.senate.gov/legislative/...",
    "title": "Roll Call Vote 117th Congress",
    "publisher": "senate.gov",
    "published": "2021-03-05",
    "bias_rating": "center"
  },
  "confidence": 0.84,
  "confidence_label": "HIGH",
  "relevance": 0.91
}
```

| Field | Notes |
|---|---|
| `kind` | `topic_context` or `record_context` |
| `subject_roster_id` | Required for `record_context`, null for `topic_context` |
| `headline` | Short enough to read at a glance on screen |
| `detail` | One sentence of substantiation |
| `source` | **Required.** A bubble without a resolvable source never airs. |
| `relevance` | Model's rating of pertinence to the current discussion |

### 3.3 Output

Bubbles go to the policy engine, routed on context track thresholds — the most permissive
in the system at `air_threshold: 0.60`, `suppress_threshold: 0.35`, reflecting that a
background fact carries far less risk than a verdict or a rhetoric finding.

---

## 4. Behavior

### 4.1 Topic detection

1. Every **30 seconds** of media time, classify the current topic from the last 90 seconds
   of transcript with a single Haiku call (§7.1).
2. A topic change is declared when the detected topic differs materially from the current
   one. Minor rewordings of the same subject are not changes.
3. Entities mentioned — roster participants referenced by name or pronoun — are extracted
   in the same call.
4. The current topic and entity set are held as track state and updated on each pass.

### 4.2 Trigger

5. A bubble is considered on topic change, subject to the throttles below.
6. **Minimum interval between bubbles: 90 seconds** of media time, regardless of how many
   topic changes occur.
7. A bubble is only produced when the overlay has been quiet — see §4.3.

### 4.3 Screen occupancy

8. Occupancy is derived from decision events on the bus. No new dependency on the overlay.
9. The screen is considered **quiet** when no verdict or rhetoric finding has aired in the
   last **20 seconds** of media time.
10. Bubbles never compete with verdicts for attention. During a fast exchange where the
    verdict track is producing steadily, this track stays silent — that is correct
    behavior, not a fault.

### 4.4 Retrieval

11. Build a search query from the current topic, and for record context, the subject.
12. Search reuses the verdict track's retrieval path: the same blocklist, the same date
    filtering, the same source-credibility labelling. **Do not build a second retrieval
    stack.**
13. Sources dated more than one year after the event date are discarded, matching verdict
    track behavior — the audience should see what was knowable at the time.
14. Record context requires a source with a credibility rating at or above the
    centre-adjacent bands, and a specific date or document reference. Vague attribution —
    "reports suggest", "critics say" — is rejected.

### 4.5 Selection and writing

15. A single Sonnet call (§7.2) selects the best candidate fact and writes the bubble copy.
16. The call returns `topic_context` or `record_context` and a relevance rating.
17. Copy must be a documented fact, not a characterisation. "Voted against the 2021
    increase" is in scope; "has a poor record on wages" is not.
18. If no candidate clears the relevance bar, **emit nothing.** Silence is a valid and
    frequent outcome.

### 4.6 Balance — record context only

19. Track a rolling count of aired `record_context` bubbles per roster participant over a
    **15-minute** media-time window.
20. **The difference between any two participants must not exceed 2.** When a participant
    is at the cap, record context about them is suppressed until the window rebalances.
21. Suppression by balance prefers, in order: record context about an underrepresented
    participant, then topic context, then nothing.
22. Balance suppressions are recorded with their own reason so the constraint's effect is
    measurable rather than invisible.
23. **The per-participant ratio is logged for every session and surfaced in the recap.**

*Rationale: every record fact can be true, sourced and fair, and the aggregate can still
be slanted. Nobody reviewing bubbles one at a time would catch it — the bias lives in the
distribution, not in any single item. On a channel whose entire premise is impartiality,
that is the failure mode most likely to do real damage, and it is cheap to prevent and
cheap to measure.*

`topic_context` is exempt. It is about subjects, not people, and has nothing to balance.

### 4.7 Repetition

24. Maintain a per-session index of aired bubbles keyed by normalised fact.
25. A fact already aired this session does not air again, even if the topic recurs.
26. Near-duplicate detection reuses the session record's normalisation from
    `checkDuplicate`, rather than implementing a second scheme.

### 4.8 Confidence

27. Confidence combines source credibility and model relevance:

| Input | Weight |
|---|---|
| Source credibility band | 0.5 |
| Model relevance rating | 0.3 |
| Source specificity — dated document or primary record | 0.2 |

28. A bubble with no resolvable source scores zero and is discarded, not suppressed.
29. Weights are initial values; tuning them against a fixture set is an acceptance
    criterion.

### 4.9 Corrections

30. On `speaker.reassigned`, re-attribute record context and recompute balance counts.
31. A reassignment that changes the subject of an aired record bubble retracts it —
    a record fact attributed to the wrong person is worse than no fact.

---

## 5. Edge cases

| Condition | Behavior |
|---|---|
| Topic detected but no usable source found | Emit nothing. Do not lower the bar to fill the slot. |
| Same topic persists for many minutes | At most one bubble per topic per session unless a distinct new fact clears the bar. |
| Topic changes during the 90 s minimum interval | Skip. The next detection pass will catch it if it persists. |
| Overlay busy for a long stretch | Track stays silent throughout. No backlog, no catch-up burst. |
| Entity is a pronoun with no clear referent | Treat as no entity. Topic context only. |
| Entity is not on the roster | Topic context only. No record context for non-participants. |
| Both participants at the balance cap | Topic context only until the window rebalances. |
| Search returns only blocklisted sources | Emit nothing. |
| Source has no publication date | Rejected for record context, allowed for topic context at reduced confidence. |
| Verdict track is dead | This track continues. It has no verdict dependency. |
| Session has one participant | Balance is inert. Record context flows unconstrained. |
| Fact is true but reads as an attack | Out of scope for automated handling — this is what the veto is for. |

---

## 6. Constraints

### Latency

No pressure. Nothing waits on this track.

| Stage | Budget |
|---|---|
| Topic detection | ≤ 3 s |
| Retrieval | ≤ 8 s |
| Selection and writing | ≤ 6 s |
| **Total, topic change to bubble** | **≤ 20 s** |

If a bubble misses its window because the screen got busy, it is dropped rather than
queued. A stale bubble is worse than no bubble.

### Cost

Roughly 120 Haiku detection calls and 20–30 Sonnet selection calls per event hour, plus
searches. **Under $1 per event hour** — the cheapest of the three tracks.

Prompt-cache the detection system prompt. Note Haiku 4.5's minimum cacheable prefix is
**4096 tokens** — if the detection prompt is shorter, caching silently does nothing.
Verify rather than assume.

### Models

| Use | Model | Notes |
|---|---|---|
| Topic and entity detection | `claude-haiku-4-5-20251001` | Every 30 s, `temperature: 0` |
| Selection and copywriting | `claude-sonnet-5` | `effort: "low"`, no `temperature` |

---

## 7. Model interaction

### 7.1 Topic and entity detection

```json
{
  "type": "object",
  "properties": {
    "topic":          { "type": "string" },
    "topic_changed":  { "type": "boolean" },
    "entities": {
      "type": "array",
      "items": { "type": "string" }
    }
  },
  "required": ["topic", "topic_changed", "entities"],
  "additionalProperties": false
}
```

`entities` contains roster ids only. Prompt must state that unresolvable pronouns yield
no entity rather than a guess.

### 7.2 Selection and writing

Input: current topic, entity set, retrieved candidates with sources, and the list of
facts already aired this session.

```json
{
  "type": "object",
  "properties": {
    "emit":      { "type": "boolean" },
    "kind":      { "type": "string", "enum": ["topic_context", "record_context"] },
    "subject_roster_id": { "type": "string" },
    "headline":  { "type": "string" },
    "detail":    { "type": "string" },
    "source_index": { "type": "integer" },
    "relevance": { "type": "number" }
  },
  "required": ["emit", "relevance"],
  "additionalProperties": false
}
```

Prompt must state: `emit: false` is a common and correct answer; state documented facts
rather than characterisations; never assert anything the cited source does not support.

---

## 8. Acceptance

1. A topic change in a fixture debate produces a relevant, sourced bubble within 20 s.
2. A bubble with no resolvable source is discarded and never reaches the policy engine.
3. The track stays silent through a stretch where verdicts are airing steadily, and
   resumes when the screen goes quiet.
4. No bubble airs within 90 s of the previous one.
5. A fact already aired does not air again when the topic recurs.
6. **Record context balance holds: across a full fixture event, the per-participant
   difference never exceeds 2, and the final ratio is logged and appears in the recap.**
7. With one participant artificially capped, the track falls back to topic context rather
   than going silent.
8. Record context is rejected when its source lacks a date or specific document reference.
9. Confidence weights are tuned against a fixture set before first broadcast.
10. A `speaker.reassigned` correction recomputes balance counts, and one that changes a
    bubble's subject retracts it.
11. Measured cost per event hour is under $1.
12. **A reviewer reading only the aired bubbles from a full event cannot tell which
    participant the operator favours.** This is the real test of §4.6 and it is a human
    judgment, not an automated one — run it on the first two fixture events.

### Fixtures required

- **A recorded debate with clear topic shifts**, for verifying detection and pacing.
- **A busy-screen fixture** — a stretch with dense verdict activity — to confirm the
  occupancy throttle holds.
- **A balance stress fixture** — a debate where one participant has a far richer public
  record than the other, which is the realistic case in which the constraint has to work.
- **A source-quality set** — candidate facts spanning primary documents, quality
  reporting, and vague attribution, for tuning the confidence weights.
