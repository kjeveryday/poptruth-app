# PRD — Live Event Feed

**Status:** Ready for build
**Depends on:** nothing
**Blocks:** Verdict track · Rhetoric track · Context track · Producer controls · Session record

Read `CLAUDE.md` first.

---

## 1. Purpose

Turn a live or recorded event into a clean, speaker-attributed, timestamped stream of
utterances on a shared event bus, and own the session lifecycle around it.

This component is the foundation of the fork. It replaces `chrome.tabCapture` and the
offscreen document from the extension, and it defines the **event envelope** that every
downstream track consumes. Nothing else can be built until its output contract is fixed.

It makes no judgments. It does not detect claims, evaluate anything, or decide what airs.

---

## 2. Scope

### In scope

- Ingest from a recorded file (development) and from RTMP push (live)
- Audio extraction and conversion to the format the ASR provider requires
- Real-time transcription with speaker diarization
- Session lifecycle: create, start, run, stop, and background re-run of a recorded session
- Speaker roster: pre-event auto-fill, operator editing, live binding, live correction
- Emission of the event envelope onto the bus
- Low-confidence transcription suppression
- Reconnect and degraded-source handling
- Audio retention and expiry

### Explicitly out of scope

- **Claim detection or any evaluation.** Downstream tracks own this entirely.
- **Windowing or batching.** The feed emits atomic utterances; each track windows on its
  own terms. Do not port `WINDOW_SIZE` into this component.
- **Any decision about what airs.** Producer controls owns that.
- **Overlay rendering.** This component has no UI beyond the operator controls needed to
  run a session.
- **Stream delay.** The 45s broadcast delay is applied in OBS, not here. This component
  runs in real time and stamps media time so downstream consumers can align.
- **Multi-tenancy.** One live session at a time. Do not build tenant isolation.
- **Languages other than English.** Language is a session parameter and must be threaded
  through, but only `en` is supported and tested.

---

## 3. Interfaces

### 3.1 Event envelope

Every event on the bus, from every component, uses this envelope. This is the contract
the whole system shares.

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

| Field | Type | Notes |
|---|---|---|
| `v` | int | Envelope version. `1` until a breaking change. |
| `id` | string | Globally unique event id. |
| `session_id` | string | The session this belongs to. |
| `type` | string | Dotted event type, from the table in 3.2. |
| `seq` | int | Monotonic per session, starting at 1. Consumers detect gaps with it. |
| `emitted_at` | ISO 8601 | Wall clock at emission. **For latency measurement only.** |
| `media_ts` | float | Seconds since session media start. |
| `payload` | object | Type-specific, per 3.2. |

**`media_ts` vs `emitted_at` is load-bearing.** Because the broadcast runs on a ~45s
delay, wall clock and what the audience is hearing are not the same thing. Every
user-visible timestamp, every card anchor, and every alignment decision uses `media_ts`.
`emitted_at` exists only so we can measure our own latency. Consumers must never use
`emitted_at` for display or ordering.

### 3.2 Events emitted

| Type | When | Payload |
|---|---|---|
| `session.created` | Session record created, not yet running | `{ title, source_type, language, roster }` |
| `session.started` | Media begins flowing | `{ started_at, source_type }` |
| `session.ended` | Operator stops, or media ends | `{ reason, duration_s, utterance_count }` |
| `utterance` | A finalized utterance | See 3.3 |
| `turn.changed` | Speaker changes between utterances | `{ from_roster_id, to_roster_id }` |
| `speaker.bound` | A diarization id binds to a roster entry | `{ diarization_id, roster_id, method }` |
| `speaker.reassigned` | Operator corrects a binding | `{ diarization_id, from_roster_id, to_roster_id }` |
| `source.degraded` | Ingest or ASR connection lost | `{ component, detail, retry_count }` |
| `source.restored` | Connection recovered | `{ component, downtime_s }` |

### 3.3 Interim transcript channel

Partial, unstable ASR results are published to a **separate non-durable channel**, not
the main bus. They carry no `seq`, are never persisted, and exist solely so the overlay
can render a live transcript ticker.

```json
{ "session_id": "ses_01J8X2A0", "text": "inflation peaked at nine", "speaker_label": "Harris" }
```

Analysis tracks must not subscribe to this channel. Acting on unstable text produces
claims about words the speaker never said.

### 3.4 Utterance payload

```json
{
  "text": "inflation peaked at 9.1 percent in 2022",
  "speaker": {
    "diarization_id": 0,
    "roster_id": "spk_01J8X2B1",
    "label": "Harris",
    "binding": "auto"
  },
  "media_ts_start": 1834.22,
  "media_ts_end": 1839.10,
  "asr_confidence": 0.94,
  "low_confidence_spans": [ { "start": 21, "end": 24, "confidence": 0.41 } ],
  "suppressed": false
}
```

| Field | Notes |
|---|---|
| `speaker.roster_id` | `null` when the voice is not bound to a roster entry. |
| `speaker.label` | Display name. `"Moderator"` or `"Unknown"` for off-roster voices. |
| `speaker.binding` | `auto` · `operator` · `unbound`. Provenance of the mapping. |
| `low_confidence_spans` | Character offsets into `text`. Empty array when clean. |
| `suppressed` | `true` when the utterance failed the confidence gate (4.6). |

### 3.5 Control API

Operator actions. Transport is an implementation choice; these are the operations.

| Operation | Effect |
|---|---|
| `createSession({ title, source, language, roster? })` | Creates a session, returns id, stream key, and pre-filled roster |
| `startSession(id)` | Begins ingest and transcription |
| `stopSession(id)` | Ends the session gracefully |
| `updateRoster(id, roster)` | Replaces the roster. Pre-event only. |
| `reassignSpeaker(id, diarization_id, roster_id)` | Live correction |
| `rerunSession(id)` | Re-processes retained audio at background priority |

### 3.6 Roster

```json
{
  "id": "spk_01J8X2B1",
  "name": "Harris",
  "full_name": "Kamala Harris",
  "role": "participant",
  "bound_diarization_id": 0
}
```

`role` is `participant` or `moderator`. Order in the roster array is significant — it
drives auto-binding (4.4).

---

## 4. Behavior

### 4.1 Ingest

1. Two source types: `file` (a local or uploaded media file) and `rtmp` (a push endpoint).
2. File sources process in real time by default so downstream timing matches live
   conditions. A re-run may process faster than real time.
3. RTMP publishers authenticate with a per-session stream key issued at session creation.
   The key is single-use and becomes invalid when the session ends.
4. RTMP accepts one publisher per session. A second publisher to an active session is
   rejected, not swapped.
5. Audio is extracted and converted to 16 kHz mono PCM16 — the format the ASR expects.
   Video is discarded and never written to disk.

### 4.2 Transcription

6. Audio streams to the ASR provider with diarization enabled.
7. Only finalized utterances are emitted as `utterance`. Partial results go to the interim
   channel (3.3).
8. Each utterance carries its own media-time span, taken from the ASR word timings — not
   from arrival time, which drifts under load.

### 4.3 Session lifecycle

9. Sessions are created, then started, as separate operations. Creation does the roster
   pre-fill so the operator can review it before anything is live.
10. Exactly one session may be in `running` state at a time. A start request while another
    session is running is rejected with a clear error.
11. Re-runs are exempt from rule 10 and execute at background priority. A re-run must never
    delay a live session.
12. **A re-run emits onto a session-scoped bus, never the live bus.** This is structural,
    not a policy toggle — a background re-run must be incapable of reaching the overlay
    during a broadcast.
13. `stopSession` flushes any in-flight utterance, emits `session.ended`, and closes the
    ASR connection.

### 4.4 Speaker binding

14. On session creation, attempt to pre-fill the roster (4.7). This is a **suggestion**.
    The operator reviews and edits it before starting.
15. During the session, the first time each diarization id appears it binds to the next
    unbound roster entry in order, and emits `speaker.bound` with `method: "auto"`.
16. Once every roster entry is bound, further new diarization ids bind to `Unknown` and
    are treated as off-roster.
17. The operator may reassign any binding at any time. A reassignment emits
    `speaker.reassigned` and **applies retroactively** — every past utterance from that
    diarization id is updated in the session record, and the correction is broadcast so
    downstream consumers can re-label already-displayed cards.
18. Off-roster voices are labeled `Moderator` when the roster has an unbound moderator
    entry, otherwise `Unknown`. **Their utterances flow downstream normally** — moderators
    make checkable factual claims constantly.

### 4.5 Turn boundaries

19. When a finalized utterance has a different bound speaker than the previous one, emit
    `turn.changed` immediately before it.
20. Turn changes are emitted on speaker change only, not on pauses.

### 4.6 Confidence gate

21. Compute a confidence gate per utterance from the ASR word confidences.
22. Any word with confidence below **0.6** is recorded in `low_confidence_spans`.
23. If the utterance mean confidence is below **0.7**, **or** any low-confidence span
    overlaps a numeral or a proper noun, set `suppressed: true`.
24. Suppressed utterances **are still emitted** — the session record needs them and the
    ticker renders them visually marked rather than hiding them. Analysis tracks skip any
    utterance where `suppressed` is `true`.
25. Every suppression is logged with its reason and the triggering confidence values.

**Both thresholds are initial values chosen without data.** They must be tuned against
the fixture set before first broadcast; acceptance requires a measured false-suppression
rate, not merely that the gate fires.

*Rationale: a misheard figure producing a confident FALSE about a named person is the
worst failure mode this system has. Numerals and proper nouns are exactly where ASR
errors are both most likely and most costly.*

### 4.7 Roster pre-fill

26. Try regex extraction from the source title first — port `parseSpeakersFromTitle` from
    `service-worker-ex.js`. If it returns two names, populate the roster from them and
    **skip the model call entirely**.
27. Regex results populate `name` only. Leave `full_name` empty and default `role` to
    `participant`. The operator fills in the rest if it matters.
28. Otherwise — regex returns nothing, or a source URL is supplied — extract participants
    with a single structured model call (7.1).
29. On model error, malformed output, or `confidence: "LOW"`, return an empty roster. A
    wrong pre-filled name the operator doesn't notice is worse than a blank field they
    have to fill in.

*Rationale: the regex is free, instant, deterministic, and already debugged, and it
handles the common two-person debate title. It cannot represent more than two speakers,
carries no roles or full names, and returns bare last names — so the model call covers
panels, town halls, moderated formats, and anything whose title isn't "X vs Y". The
operator review step in rule 14 is what makes a cheap first guess safe.*

### 4.8 Degraded source

30. On ingest or ASR disconnect, emit `source.degraded` and begin reconnecting with
    exponential backoff.
31. The session stays in `running` state throughout. Do not tear it down.
32. On recovery, emit `source.restored` with the downtime. Audio during the gap is lost
    and is not backfilled.
33. After the retry ceiling is reached, emit `session.ended` with `reason: "source_lost"`
    and raise a distinct operator alert.

### 4.9 Retention

34. Session audio is retained for **90 days**, then deleted automatically. The window is
    sized for the research side — a full term of events stays re-runnable, so eval sets
    can be rebuilt against a wide corpus rather than only recent events.
35. Transcripts and the session record are **not** subject to this window — they persist
    indefinitely.
36. Every deletion is logged.

---

## 5. Edge cases

| Condition | Behavior |
|---|---|
| Second RTMP publisher connects to a running session | Reject the connection. Session continues uninterrupted. |
| Stream key used after session end | Reject. Keys are single-use. |
| Start requested while another session is running | Reject with a clear error naming the running session. |
| Roster is empty at start | Allow it. Every voice is `Unknown`; operator can still reassign live. |
| More distinct voices than roster entries | Extra voices bind to `Unknown`. Never overwrite an existing binding. |
| Fewer voices than roster entries | Unbound entries stay unbound. Not an error. |
| Operator reassigns to an already-bound roster entry | Swap the two bindings and emit two `speaker.reassigned` events. |
| ASR returns an empty transcript | Drop it. Emit nothing. |
| ASR returns text with no word timings | Emit with `media_ts_start` = arrival time and log a warning. |
| Utterance arrives after `stopSession` | Drop it. `session.ended` has already been emitted. |
| Audio present but silent for an extended period | No special handling. Silence is normal between turns. |
| File source ends mid-utterance | Flush the partial as a final utterance, then `session.ended`. |
| Re-run requested for a session whose audio has expired | Reject with a clear error. Do not partially re-run. |
| Regex returns one name, not two | Treat as a miss. Fall through to the model call. |
| Clock skew between ingest and ASR | `media_ts` derives from ASR word timings, never from wall clock. |

---

## 6. Constraints

### Latency budget

Measured from audio reaching the server to the `utterance` event hitting the bus.

| Stage | Budget |
|---|---|
| Ingest + transcode | ≤ 500 ms |
| ASR finalization | ≤ 3 s |
| Envelope construction and emit | ≤ 50 ms |
| **Total** | **≤ 3.5 s** |

This budget is the floor for every downstream track. Track PRDs state their own budgets
on top of it, and the total must stay inside the ~45s broadcast delay with headroom.

### Other constraints

- One live session at a time. Re-runs never preempt a live session.
- `seq` must be gapless within a session. A gap is a defect, not a warning.
- Video is never written to disk.
- The component must survive an ASR disconnect without losing the session.

---

## 7. Model interaction

This component makes at most **one** model call per session, off the live path, and only
when the regex path misses (4.7).

### 7.1 Roster pre-fill

| Property | Value |
|---|---|
| Model | `claude-haiku-4-5-20251001` |
| When | Session creation, on regex miss only. Never during a live session. |
| Latency | Not on the live path. Up to 10 s is acceptable. |
| Input | Page title, meta description, and any structured event metadata from the URL |

Output schema — enforce with `output_config.format`, do not parse free text:

```json
{
  "type": "object",
  "properties": {
    "participants": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name":      { "type": "string" },
          "full_name": { "type": "string" },
          "role":      { "type": "string", "enum": ["participant", "moderator"] }
        },
        "required": ["name", "role"],
        "additionalProperties": false
      }
    },
    "event_date": { "type": "string" },
    "confidence": { "type": "string", "enum": ["HIGH", "MEDIUM", "LOW"] }
  },
  "required": ["participants", "confidence"],
  "additionalProperties": false
}
```

**Failure handling:** any error, malformed output, or `confidence: "LOW"` returns an empty
roster.

---

## 8. Acceptance

The component is done when all of these are demonstrable.

1. A recorded debate file processes end to end and emits a gapless `seq` sequence.
2. `media_ts` on the first and last utterance match the audible positions in the source
   file to within 1 second.
3. An RTMP push from OBS produces utterances within the 3.5 s budget, measured as
   `emitted_at` minus the ASR word timing.
4. An RTMP connection with a wrong or expired stream key is rejected.
5. Killing the RTMP publisher mid-session emits `source.degraded`, and restarting it
   emits `source.restored` with the session still `running` and `seq` still gapless.
6. Speakers auto-bind in roster order, and an operator reassignment updates past
   utterances in the session record and broadcasts the correction.
7. An utterance containing a deliberately garbled number is marked `suppressed: true`
   with the numeral in `low_confidence_spans`.
8. **False-suppression rate is measured against the fixture set and both confidence
   thresholds are tuned from that measurement.** Shipping the initial 0.6 / 0.7 values
   untested does not satisfy this.
9. A moderator not on the roster is labeled `Moderator` and their utterances flow
   downstream normally.
10. A two-person debate title populates the roster via regex with no model call made.
11. A panel title falls through to the model call and returns more than two participants
    with roles.
12. Starting a second live session while one is running is rejected.
13. A re-run of a retained session produces an identical transcript to the original, on a
    session-scoped bus that the live overlay never receives.
14. Audio past 90 days is gone; the transcript and session record remain.

### Fixtures required

- **Two recorded debates**, 20+ minutes each, with at least three distinct speakers
  including a moderator. One should have overlapping speech.
- **A hand-labeled speaker ground truth** for one of them — speaker id per utterance, for
  measuring diarization and binding accuracy.
- **A synthetic low-confidence clip** — audio with a deliberately unclear number — to
  verify the confidence gate.
- **A title corpus**: at least 20 real event titles spanning two-person debates, panels,
  town halls, and solo speeches, for verifying the regex-then-model routing.
