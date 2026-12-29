# PRD — Session Record

**Status:** Ready for build
**Depends on:** Live event feed (event envelope) · Producer controls (decision events)
**Blocks:** Post-event recap · Verdict track (dedup) · Broadcast overlay (scoreboard)

Read `CLAUDE.md` first.

---

## 1. Purpose

Durable memory for everything that happens in a session.

The record subscribes to the event bus, stores every event verbatim in an append-only
log, and maintains a small set of derived views that other components read. It is the
substrate for the post-event recap, the claim-dedup index, the live scoreboard, and the
research corpus.

**The raw event log is the research export.** There is no separate export format and no
transformation step. This makes the event vocabulary a published interface rather than
an internal detail — see §3.1.

The record makes no judgments and makes no model calls.

---

## 2. Scope

### In scope

- Subscribing to the bus and persisting every event verbatim
- Append-only event log, ordered and gapless per session
- Derived views: recap projection, scoreboard state, claim dedup index
- Serving live reads for dedup and scoreboard during an event
- Recording producer decisions — what aired, what didn't, and why
- Applying corrections as new events and rebuilding affected views
- Maintaining the event vocabulary reference

### Explicitly out of scope

- **Any judgment.** The record stores what happened; it never decides anything.
- **Model calls.** This component calls no model, ever.
- **The recap document itself.** The record exposes the projection; rendering the recap
  belongs to that feature.
- **Audio storage.** The live event feed owns audio and its 90-day expiry.
- **Interim ASR results.** They are on a separate non-durable channel and are never
  persisted.
- **A separate export pipeline.** The log is the export.
- **Access control or multi-tenancy.** Single operator, single tenant.

---

## 3. Interfaces

### 3.1 The event log is a published interface

Because researchers consume the raw log, event names and payload shapes are a contract
with people outside this codebase.

**Stability commitment:**

1. A maintained vocabulary reference at `docs/event-vocabulary.md` lists every event
   type, its payload shape, and which component emits it.
2. Every change to that vocabulary is recorded in a changelog section of that document,
   dated, describing what changed.
3. The envelope `v` field is retained as an escape hatch. Bumping it signals that the
   additive-only expectation has been broken.
4. Prefer adding a new event type over changing an existing one.

There is no per-event-type version field. The discipline is documentary, not enforced —
which means the vocabulary reference has to actually be kept current.

### 3.2 Storage requirements

Storage technology is an implementation choice. It must provide:

- **Append-only writes**, ordered by `(session_id, seq)`
- **Gapless verification** — the ability to detect a missing `seq` within a session
- **Range queries** by `session_id`, `seq`, `media_ts`, and `type`
- **Durable retention with no expiry.** Unlike audio, the log and its views persist
  indefinitely.

The events are small and low-volume — a three-hour debate produces on the order of a few
thousand. Do not build for scale this does not have.

### 3.3 Derived views

Three views, each rebuildable from the log at any time. A view is a cache, never a source
of truth.

| View | Read by | Contents |
|---|---|---|
| `recap` | Post-event recap | Aired verdicts grouped by speaker, with sources, timestamps, and summary counts |
| `scoreboard` | Broadcast overlay | Per-speaker running tally by verdict, **aired only** |
| `dedup_index` | Verdict track | Normalized claim keys with media timestamps, for suppressing repeats |

**Scoreboard counts aired verdicts only.** The audience must never see a tally that
includes something the producer killed.

### 3.4 Decision record

Every item evaluated by the policy engine produces a decision event. Shapes are owned by
`prds/producer-controls.md` (3.3 and 3.4); the record stores them verbatim.

**There is no approval queue.** Almost every decision is automatic — a threshold
comparison with no human involved. Outcomes:

| Outcome | Meaning |
|---|---|
| `aired` | Above the track's air threshold |
| `aired_marked` | In the uncertainty band, aired with visible marking |
| `suppressed` | Below the suppress threshold, never displayed |
| `vetoed` | Aired, then pulled by the operator |
| `killed` | Removed by a track or global kill |

**Suppressions must be recorded, not discarded.** Knowing what the system chose not to
show — and at what confidence — is the only way to tell whether thresholds are set
sensibly. It is also the larger of the two evaluation signals here, simply because there
will be far more suppressions than vetoes.

Vetoes are rarer and correspondingly more valuable per instance: a human deciding
something was wrong enough to pull off air. They carry an optional reason code. Do not
build analysis that assumes vetoes are plentiful — under normal operation the operator
does nothing at all, and a session with zero vetoes is the expected case rather than a
sign the record is broken.

### 3.5 Query API

| Operation | Returns |
|---|---|
| `getEvents(session_id, { from_seq?, to_seq?, type? })` | Raw log slice |
| `getRecap(session_id)` | Recap projection |
| `getScoreboard(session_id)` | Current per-speaker tally |
| `checkDuplicate(session_id, claim_text)` | Match result, see 4.5 |
| `rebuildViews(session_id)` | Recomputes all views from the log |
| `listSessions({ from?, to? })` | Session summaries |

---

## 4. Behavior

### 4.1 Ingestion

1. The record subscribes to the bus as a single consumer. **Components do not write to it
   directly** and do not know it exists.
2. Every event is stored verbatim — the full envelope, unmodified. Do not normalize,
   reshape, or drop fields on write.
3. Writes are asynchronous and never block publication. **Nothing waits on the record to
   air.** This matches existing behavior: the extension's `updateVerdict()` replaces the
   card and then calls `logVerdict()`, and `sessionLog` has no durability gate at all.
4. A write failure is logged and retried with backoff. It never propagates to the
   emitting component.
5. Interim ASR results are on a separate channel and are never persisted.

### 4.2 Ordering and gaps

6. Events are stored in `seq` order per session.
7. Out-of-order arrival is buffered briefly and reordered before write.
8. A gap that persists past the reorder window is recorded as a `record.gap_detected`
   event and raised to the operator. **A gap is a defect, not a warning** — it means
   something aired that was never recorded.

### 4.3 Corrections

9. Corrections are appended as new events. Nothing in the log is ever mutated or deleted.
10. On a correction event, recompute the affected views. The log keeps both the original
    and the correction, so it is always possible to reconstruct what aired versus what
    was later known to be right.
11. `speaker.reassigned` triggers a scoreboard and recap rebuild for that session — a
    reassignment moves every affected claim from one speaker's tally to another's.

### 4.4 Scoreboard

12. The scoreboard tallies verdicts with outcome `aired` or `aired_marked`, grouped by
    `roster_id`. Suppressed, vetoed and killed items are excluded.
13. `UNVERIFIABLE` never appears — it is filtered before display and so never airs.
14. Off-roster speakers accumulate under their label (`Moderator`, `Unknown`) and are
    shown separately from roster participants.
15. **A veto decrements the tally.** The scoreboard must reflect what stands, not what
    briefly appeared on screen.
16. On any correction affecting attribution, the scoreboard rebuilds and re-broadcasts.

### 4.5 Dedup index

17. The index stores a normalized key per checked claim, with its `media_ts` and the
    original claim text.
18. Normalization ports `normalizeClaimKey()` from `service-worker-ex.js`: lowercase,
    strip non-alphanumeric, keep words of four characters or more, sort, join.
19. `checkDuplicate` returns a match when any of these hold, ported from `isDuplicate()`:
    - exact normalized key match
    - word overlap ratio at or above **0.35**
    - a matching currency figure in both claims
20. The index is scoped to the session and windowed to the last **200 seconds** of media
    time, matching `CLAIM_DEDUP_MS`.
21. **The index survives a restart**, because it lives in the record rather than in
    process memory. This is a deliberate departure from the extension, where
    `recentClaims` is a `Map` that empties whenever the service worker is recycled —
    causing the same claims to be re-checked and re-aired mid-event.
22. Suppressed claims **are** indexed. They were evaluated, and re-evaluating them
    minutes later wastes tokens for the same outcome.

### 4.6 Recap projection

23. The projection contains: session metadata, participants, verdicts that aired grouped
    by speaker with timestamps and sources, aired rhetoric findings, and summary counts.
24. Items with outcome `suppressed`, `vetoed` or `killed` are **excluded** from the recap
    but remain in the log.
25. Context bubbles are excluded — they are background facts, not claims about anyone.
26. The projection is computed on demand, not maintained live. A recap is read once,
    after the event.

### 4.7 Re-runs

27. Re-run events arrive on a session-scoped bus and are recorded against a distinct
    session id derived from the original.
28. A re-run never modifies the original session's log or views.

---

## 5. Edge cases

| Condition | Behavior |
|---|---|
| Event arrives for an unknown `session_id` | Store it anyway, flag the session as orphaned. Losing data is worse than an untidy record. |
| Duplicate `seq` within a session | Keep the first, log the collision. Do not overwrite. |
| Gap that never fills | Emit `record.gap_detected`, alert the operator, keep accepting events. |
| Correction referencing an event not in the log | Store the correction, flag it as dangling. |
| View rebuild requested during a live event | Allow it. Views are caches; rebuild is always safe. |
| `checkDuplicate` called before any claims exist | Return no match. Not an error. |
| Two claims tie on overlap ratio | First match wins. Order by `seq`. |
| Scoreboard read before any verdict has aired | Return zeroed tallies for every roster entry. |
| Session ends with a veto reason still unsupplied | Record the veto with a null reason. Nothing waits on operator paperwork. |
| Veto arrives for an item already recorded as aired | Append the veto decision. The log keeps both — it aired, then it didn't. |
| Write fails permanently | Log loudly, alert the operator, do not block the live path. |
| Recap requested for a session with zero aired verdicts | Return a valid empty recap, not an error. |

---

## 6. Constraints

| Constraint | Value |
|---|---|
| Write path latency impact on air | **Zero.** Writes are async and off the critical path. |
| `checkDuplicate` response time | ≤ 50 ms — it sits inside the verdict track's budget |
| `getScoreboard` response time | ≤ 100 ms |
| View rebuild for a 3-hour session | ≤ 10 s |
| Log retention | Indefinite. No expiry. |
| Loss window on crash | ≤ 5 s of events |

---

## 7. Model interaction

**None.** This component makes no model calls under any circumstance. If a change appears
to require one, the requirement belongs in a different component.

---

## 8. Acceptance

1. Every event published on the bus during a session appears in the log, verbatim and in
   `seq` order.
2. A deliberately dropped event produces `record.gap_detected` and an operator alert.
3. Killing and restarting the record mid-session resumes without losing ordering, and the
   gap is detected and reported.
4. `checkDuplicate` reproduces the extension's `isDuplicate()` behavior on a fixture set
   of claim pairs — exact match, 0.35 overlap, and shared currency figures all detected.
5. **The dedup index survives a process restart**, and the same claim is not re-checked
   after one.
6. A `speaker.reassigned` correction moves every affected claim between speakers in both
   the scoreboard and the recap, while the log retains the original attribution.
7. The scoreboard counts only `aired` and `aired_marked` verdicts, and a veto decrements
   the relevant speaker's tally.
8. A recap for a completed session groups by speaker, matches the aired verdicts in the
   log, and returns valid output for a session with zero verdicts.
9. Deleting all views and calling `rebuildViews` reproduces them exactly.
10. A re-run writes to a distinct session id and leaves the original untouched.
11. `docs/event-vocabulary.md` exists, covers every event type currently emitted, and a
    reviewer can reconstruct the meaning of a log slice using only that document.

### Fixtures required

- **A recorded session log** from a full event, for view rebuild and recap testing.
- **A claim-pair fixture set** — at least 30 pairs labelled duplicate or distinct,
  covering exact repeats, paraphrases, shared figures with different framing, and
  genuinely different claims that share vocabulary.
- **A correction scenario** — a session log containing a mid-event `speaker.reassigned`
  with known-correct before and after tallies.
