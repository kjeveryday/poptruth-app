# PRD — Producer Controls

**Status:** Ready for build
**Depends on:** Live event feed · Session record
**Blocks:** Verdict track · Rhetoric track · Context track · Broadcast overlay · Twitch channel

Read `CLAUDE.md` first.

---

## 1. Purpose

Decide what airs, and give the operator an eject button when something goes wrong.

**There is no approval queue and no human in the flow.** Output airs automatically based
on per-track confidence thresholds. The operator's role is emergency intervention —
vetoing a bad item, killing a misbehaving track, or taking the whole thing off. A
producer who is doing nothing is the normal case.

This splits into two parts that must not be conflated:

| Part | In the live path? | Human involved? |
|---|---|---|
| **Policy engine** — threshold evaluation, routing | Yes | No |
| **Operator console** — monitoring and intervention | No | Yes, rarely |

The policy engine is a synchronous threshold comparison measured in microseconds. The
console is a control plane that reads state and issues occasional commands. Nothing in
the live path ever waits on the console.

---

## 2. Scope

### In scope

- Per-track confidence thresholds and the three-way air / mark / suppress decision
- Veto: retracting an item that is already on screen
- Kill switches, per-track and global
- Live threshold adjustment
- The operator console: session control, roster editing, speaker reassignment, alerts,
  feed toggle
- Feed on/off state and its segment log
- Emitting decision events to the session record

### Explicitly out of scope

- **Approval queues, review states, or anything that blocks airing.** Nothing waits for a
  human. If a design discussion produces a queue, it is out of scope by definition.
- **Computing confidence.** Each track computes and emits its own confidence; this
  component only compares it to a threshold.
- **Rendering.** The overlay owns display, including the marked-uncertainty treatment.
- **Session lifecycle logic.** The console calls the live event feed's control API; it
  does not reimplement it.
- **Driving OBS.** Optional integration, not a requirement — see 4.7.

---

## 3. Interfaces

### 3.1 Confidence contract

Every airable item from every track carries:

```json
{
  "confidence": 0.82,
  "confidence_label": "HIGH"
}
```

| Field | Notes |
|---|---|
| `confidence` | Float, 0–1. Thresholds operate on this. |
| `confidence_label` | `HIGH` · `MEDIUM` · `LOW`. Display only. |

**How each track computes `confidence` is that track's business** and is specified in its
own PRD. This component never inspects the reasoning behind the number — it compares it
to a threshold and routes. That keeps calibration where the domain knowledge is.

Model self-reported confidence is weakly calibrated. Tracks with a better signal
available — panel agreement in the verdict track, for instance — should prefer it.

### 3.2 Track policy

```json
{
  "track": "verdict",
  "air_threshold": 0.75,
  "suppress_threshold": 0.45,
  "enabled": true
}
```

| Range | Outcome |
|---|---|
| `confidence >= air_threshold` | Airs normally |
| `suppress_threshold <= confidence < air_threshold` | Airs with uncertainty marking |
| `confidence < suppress_threshold` | Never airs. Logged only. |

Per-track defaults, all initial values requiring tuning:

| Track | `air_threshold` | `suppress_threshold` | Rationale |
|---|---|---|---|
| Verdict | 0.75 | 0.45 | Highest risk — a wrong FALSE about a named person |
| Rhetoric | 0.85 | 0.60 | Highest risk of being contested; a bad-faith accusation needs a higher bar |
| Context | 0.60 | 0.35 | Background facts about a topic carry far less risk |

### 3.3 Decision events

Emitted for every item the engine evaluates, consumed by the session record.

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

`outcome` is one of:

| Value | Meaning |
|---|---|
| `aired` | Above the air threshold |
| `aired_marked` | In the uncertainty band |
| `suppressed` | Below the suppress threshold |
| `vetoed` | Aired, then pulled by the operator |
| `killed` | Removed by a track or global kill |

### 3.4 Veto event

```json
{
  "target_id": "evt_01J8X2K9",
  "reason_code": "verdict_wrong",
  "note": null,
  "aired_duration_s": 4.2,
  "vetoed_at_media_ts": 1846.10
}
```

**Reason is optional at veto time.** The operator taps veto, the item disappears, done.
The console prompts for a reason afterward and it can be skipped. Blocking an emergency
action on paperwork is how emergency actions get avoided.

Reason codes, when supplied:

```
wrong_speaker · bad_transcription · claim_misread · evidence_weak
verdict_wrong · offensive · legal_risk · technical_fault · other
```

### 3.5 Console operations

| Operation | Effect |
|---|---|
| `veto(target_id, reason?)` | Retract from screen, emit veto event |
| `killTrack(track)` | Clear that track's items, block new ones |
| `reviveTrack(track)` | Resume the track |
| `killAll()` | Clear the overlay to a safe state, block everything |
| `setThreshold(track, air, suppress)` | Adjust live, forward-only |
| `setFeedVisible(bool)` | Toggle the video feed, log the segment |

Session start/stop, roster editing and speaker reassignment are **proxied to the live
event feed's control API** (see that PRD, 3.5). The console is a UI over those
operations, not a second implementation of them.

---

## 4. Behavior

### 4.1 Policy evaluation

1. Every airable item passes through the engine before reaching the overlay.
2. The engine compares `confidence` to the track's thresholds and routes per 3.2.
3. Evaluation is synchronous, local, and involves no I/O and no human. It must not
   perceptibly add to the latency budget.
4. Every evaluation emits a decision event, including suppressions. **Suppressed items
   are recorded** — knowing what the system chose not to show is how thresholds get tuned.
5. A disabled track suppresses everything and emits `killed` decisions.

### 4.2 Uncertainty marking

6. Items in the middle band air with `marked: true` on the payload.
7. The overlay renders the marking; this component only sets the flag.
8. Marked items still count toward the scoreboard. They aired, and the audience saw them.

### 4.3 Veto

9. Veto is available on any item currently on screen.
10. On veto: emit the veto event, instruct the overlay to retract, and record the outcome.
11. Retraction is immediate. The overlay animates the item out rather than cutting it, so
    a veto doesn't read as a glitch.
12. Vetoed items are **removed from the scoreboard** — the tally must reflect what stands,
    not what briefly appeared.
13. A veto cannot be undone. Re-airing requires the item to be re-detected naturally.
14. If a reason is not supplied within 60 seconds, the veto is recorded with a null
    reason. The console does not nag.

### 4.4 Kill switches

15. `killTrack` clears that track's currently displayed items and blocks new ones. Other
    tracks are unaffected.
16. `killAll` clears every item from the overlay and blocks all tracks. The overlay drops
    to its resting state — scoreboard and branding only, no cards.
17. Kills are reversible via `reviveTrack`. Items suppressed during a kill are not
    replayed on revival.
18. Every kill and revival is logged with media timestamp and duration.
19. **Both kill paths must work when the rest of the system is degraded.** The kill switch
    is the last thing to fail, not the first.

### 4.5 Threshold adjustment

20. Thresholds are set per track at session creation and adjustable during the session.
21. Adjustments apply **forward only**. Already-decided items are never re-evaluated.
22. Every adjustment emits an event carrying old value, new value, and media timestamp, so
    a later analysis can segment the session by the policy in force.
23. `air_threshold` must be greater than `suppress_threshold`. Reject invalid pairs.

### 4.6 Alerts

24. The console surfaces operator alerts. Alerts never block anything.
25. Alert conditions:
    - `source.degraded` from the live event feed
    - `record.gap_detected` from the session record
    - A track erroring repeatedly or falling silent
    - Model API failures or rate limiting
    - A spike in suppressions, which usually means thresholds are wrong for this event
26. Alerts carry severity and clear automatically when their condition resolves.

### 4.7 Feed toggle

27. The console exposes a feed on/off toggle and holds the authoritative state.
28. Toggling emits a layout event so the overlay recomposes rather than leaving a hole
    where the video was.
29. **Every flip is written to a segment log** with media timestamp and wall-clock time,
    so a takedown can be mapped back to a specific stream and window.
30. Driving the OBS scene directly via obs-websocket is optional. When it is not
    available, the operator switches the scene manually and the console records the state.

---

## 5. Edge cases

| Condition | Behavior |
|---|---|
| Item arrives with no `confidence` | Treat as 0. Suppress and log a defect — a track emitting unscored items is broken. |
| Item arrives with confidence outside 0–1 | Clamp, log a defect. |
| Veto on an item that already expired from screen | Record the veto anyway. It still removes it from the scoreboard and the record. |
| Veto during a global kill | Accept it. Kills and vetoes are independent. |
| `killAll` while already killed | No-op. Do not error. |
| Threshold set with air below suppress | Reject, keep the previous values, alert. |
| Threshold changed mid-flight for an item being evaluated | Item uses the value in force when it entered the engine. |
| Track dies without a kill | Alert on silence. Do not auto-kill — a quiet stretch of debate looks identical to a dead track. |
| Console disconnects mid-event | **Airing continues normally.** The console is not in the path. Alert on reconnect with what was missed. |
| Two operators connected | Both may act. Last write wins, every action attributed. |
| Feed toggled with no overlay connected | Record the state change. Apply when the overlay connects. |

---

## 6. Constraints

| Constraint | Value |
|---|---|
| Policy evaluation added latency | ≤ 10 ms |
| Veto to visual retraction | ≤ 500 ms |
| Kill switch to cleared overlay | ≤ 1 s |
| Console availability | **Not required for airing.** The system runs unattended. |
| Threshold adjustment effect | Next item, forward only |

---

## 7. Model interaction

**None.** The policy engine is arithmetic. If a proposal here requires a model call, it
belongs in a track.

---

## 8. Acceptance

1. An item above `air_threshold` airs unmarked; one in the middle band airs with
   `marked: true`; one below `suppress_threshold` never reaches the overlay.
2. All three cases emit decision events to the session record, including the suppression.
3. Policy evaluation adds no measurable latency to the path.
4. **With the console closed entirely, a full session runs and airs correctly.**
5. A veto retracts the item within 500 ms, removes it from the scoreboard, and records
   the outcome with `aired_duration_s`.
6. A veto with no reason supplied records successfully with a null reason.
7. `killTrack` clears only that track; other tracks keep airing.
8. `killAll` clears the overlay within 1 s and blocks every track.
9. The kill switch works while the ASR is disconnected and the session is degraded.
10. A live threshold change affects the next item and not the previous one, and the change
    is logged with both values.
11. An invalid threshold pair is rejected and the previous values remain in force.
12. Toggling the feed emits a layout event and writes a segment log entry with both media
    and wall-clock time.
13. Killing the console mid-session and reconnecting shows what was missed, with airing
    uninterrupted throughout.

### Fixtures required

- **A scored item set** spanning all three confidence bands for each track, for verifying
  routing.
- **A recorded session** to replay through the engine at several threshold settings, to
  measure how much output each setting would have aired, marked, and suppressed. This is
  what the initial thresholds get tuned against.
