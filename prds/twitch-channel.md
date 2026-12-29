# PRD — Twitch Channel

**Status:** Ready for build
**Depends on:** Live event feed · Verdict track · Producer controls · Session record
**Blocks:** nothing

Read `CLAUDE.md` first.

---

## 1. Purpose

Turn the broadcast from something the audience watches into something they play along
with.

The component owns the Twitch integration: audience polls timed against the broadcast
delay, source links in chat, and the end-of-session audience accuracy reveal.

**The delay is what makes this work.** A verdict is computed roughly 30 seconds before
the audience hears the claim it refers to. That gap is normally a liability — a verdict
arriving after the moment has passed. Here it becomes the mechanism: hold the verdict,
open a poll the instant the audience hears the claim, let them commit, then reveal. The
latency stops being something to hide and becomes the segment.

---

## 2. Scope

### In scope

- Twitch authentication and connection lifecycle
- Poll scheduling against the broadcast delay
- Poll creation, closing, and result capture
- Verdict reveal timed to poll close
- Source links posted to chat, plus a viewer command
- Audience accuracy tracking and the end-of-session reveal
- Graceful degradation when polls are unavailable

### Explicitly out of scope

- **The Twitch Extension.** Per-viewer interactivity is a later phase. This component
  uses only the Helix API and chat.
- **Predictions API.** Channel-point stakes are not in v1.
- **Moderation.** Chat moderation is Twitch's job and the operator's.
- **Overlay rendering.** The reveal card is the overlay's; this component signals timing.
- **Applying the broadcast delay.** That is set in OBS. This component reads its value
  and schedules against it.
- **Model calls.** This component makes none.

---

## 3. Interfaces

### 3.1 Twitch requirements

| Requirement | Notes |
|---|---|
| OAuth scopes | `channel:manage:polls`, `chat:read`, `chat:edit` |
| Channel status | **Polls require Affiliate or Partner.** Chat works on any channel. |
| Concurrent polls | **One per channel.** This is the binding constraint on §4.2. |
| Poll duration | 15–1800 s per Twitch. Verify current limits against the API before build. |
| Chat rate limit | Higher as broadcaster than as a normal user, but still throttled — §4.5. |

**If the channel is not Affiliate, polls are disabled and everything else still runs.**
Detect this at session start and log it clearly rather than failing on the first poll
attempt mid-broadcast.

### 3.2 Configuration

```json
{
  "broadcast_delay_s": 45,
  "poll_duration_s": 25,
  "reveal_gap_s": 3,
  "min_poll_interval_s": 120,
  "poll_min_confidence": 0.80
}
```

`broadcast_delay_s` must match what OBS is actually doing. A mismatch desynchronises
every poll, so it is surfaced in the operator console rather than buried in config.

### 3.3 Poll record

```json
{
  "claim_event_id": "evt_01J8X2K9",
  "twitch_poll_id": "poll_abc",
  "claim_text": "inflation peaked at 9.1 percent in 2022",
  "opened_at_media_ts": 1834.22,
  "closed_at_wall": "2026-07-30T20:16:12Z",
  "votes": { "True": 412, "False": 155 },
  "audience_answer": "True",
  "verdict": "TRUE",
  "audience_correct": true
}
```

---

## 4. Behavior

### 4.1 Scheduling

1. When a verdict airs, compute the wall-clock moment the audience will hear the
   originating claim:

   ```
   audience_hears_at = session_start_wall + claim_media_ts + broadcast_delay_s
   ```

2. If that moment is still in the future by more than the poll duration, the claim is
   **pollable** and enters the scheduler.
3. If it has already passed — the pipeline was slower than the delay — the claim is not
   pollable. Log it. A poll about something the audience already heard has no tension.
4. The scheduler fires at `audience_hears_at`, accurate to within 1 second.

### 4.2 Selection

5. Only one poll can be active. When the scheduler fires while a poll is running, the
   candidate is **dropped, not queued** — by the time the current poll ends, the moment
   has passed.
6. Every dropped candidate is logged, so poll coverage is measurable.
7. A claim is a candidate when all hold:
   - verdict is `FALSE`, `MISLEADING`, or `TRUE`
   - `confidence >= poll_min_confidence`
   - claim text fits the poll title limit without becoming unintelligible (§4.3)
   - at least `min_poll_interval_s` has elapsed since the last poll closed
8. Preference order among simultaneous candidates: `FALSE`, then `MISLEADING`, then
   `TRUE`. Confident false claims are where an audience is most likely to guess wrong,
   which is what makes the reveal land.
9. `SUBSTANTIALLY TRUE` is never polled. The distinction from `TRUE` is too fine to put
   to a binary vote fairly.

### 4.3 Poll construction

10. Title is the claim text, truncated at a word boundary with an ellipsis if needed.
11. **If truncation would render the claim unintelligible or change its meaning, do not
    poll it.** A misleading poll question is worse than no poll.
12. Two choices: `True` and `False`. Two options keep the vote unambiguous and the
    mapping defensible.
13. Verdict-to-answer mapping for scoring:

| Verdict | Correct answer |
|---|---|
| `TRUE` | True |
| `SUBSTANTIALLY TRUE` | *(not polled)* |
| `FALSE` | False |
| `MISLEADING` | False |

### 4.4 Reveal

14. On poll close, capture the results and wait `reveal_gap_s`.
15. Signal the overlay to air the verdict card. The overlay owns the treatment; this
    component owns the timing.
16. Post the result to chat: the audience split, the verdict, and the source links.
17. **If the claim was vetoed while its poll was running, cancel the poll, air nothing,
    and exclude it from scoring.** A vetoed claim must not become an audience question.

### 4.5 Chat

18. Auto-post sources for `FALSE` and `MISLEADING` verdicts only. Those are the ones
    viewers actually want to check.
19. Every aired claim gets a short sequential id, shown on its overlay card, so viewers
    can reference it.
20. Viewer command `!sources <id>` returns the sources for any aired claim in the session.
21. Command `!score` returns the running audience accuracy.
22. Throttle all posting to stay inside Twitch's limit with headroom. **Under load, drop
    messages rather than queue them** — a source link arriving three minutes late is noise.
23. Commands are rate-limited per user to prevent one viewer flooding chat.

### 4.6 Audience scoring

24. For each closed poll, the audience answer is the plurality choice.
25. A poll is scored correct when the audience answer matches the mapping in §4.3.
26. Polls that were cancelled, vetoed, or received zero votes are excluded.
27. At session end, emit the final tally for the overlay: correct, total, and percentage.
28. The tally is written to the session record and appears in the recap.

### 4.7 Connection lifecycle

29. Authenticate at session start. Refresh tokens before expiry rather than on failure.
30. On chat disconnect, reconnect with backoff. **Polls and chat fail independently** —
    losing chat must not stop polls, or vice versa.
31. On any Twitch API failure, log, alert the operator, and continue. **Twitch being down
    must never affect the broadcast pipeline.** This component is a leaf.

---

## 5. Edge cases

| Condition | Behavior |
|---|---|
| Channel is not Affiliate | Disable polls at session start, log clearly, run everything else. |
| `broadcast_delay_s` doesn't match OBS | Polls desynchronise. Surface the configured value in the console so it can be checked before going live. |
| Verdict arrives after the audience already heard the claim | Not pollable. Log it — a high rate here means the pipeline is too slow for the configured delay. |
| Poll fires while another is active | Drop the candidate, log it. Never queue. |
| Claim vetoed during its poll | Cancel the poll, air nothing, exclude from scoring. |
| Poll closes with zero votes | Air the verdict normally, exclude from scoring. |
| Exact tie in poll votes | Exclude from scoring. Air the verdict normally. |
| Chat disconnected when a source post is due | Drop it. Do not backfill on reconnect. |
| `!sources` for an unknown or unaired id | Reply that it's not found. Never reveal a suppressed claim. |
| Twitch API rate limit hit | Back off, drop non-essential posts, keep polls working. |
| Session ends with a poll still open | Close it, score it if it has votes, then emit the final tally. |
| Zero polls ran all session | Emit no accuracy tally rather than 0/0. |

---

## 6. Constraints

| Constraint | Value |
|---|---|
| Scheduler firing accuracy | ≤ 1 s from target |
| Poll creation to visible on Twitch | ≤ 2 s |
| Impact on the broadcast pipeline | **Zero.** This component is a leaf and fails alone. |
| Chat posting | Throttled below Twitch's limit with headroom |
| Model calls | None |

---

## 7. Model interaction

**None.** Selection is rule-based, poll construction is truncation, scoring is
comparison. If a proposal here needs a model call, it belongs upstream in a track.

---

## 8. Acceptance

1. A poll opens within 1 s of the moment the audience hears the claim, verified by
   watching the delayed stream rather than by reading logs.
2. The poll closes, the verdict card airs after `reveal_gap_s`, and the result posts to
   chat.
3. A second candidate arriving during an active poll is dropped and logged, not queued.
4. `FALSE` is preferred over `MISLEADING` over `TRUE` when candidates compete.
5. `SUBSTANTIALLY TRUE` is never polled.
6. A claim whose text can't be truncated intelligibly is not polled.
7. **Vetoing a claim mid-poll cancels the poll and excludes it from scoring.**
8. Sources auto-post for `FALSE` and `MISLEADING` only; `!sources <id>` works for any
   aired claim.
9. `!sources` for a suppressed claim returns not-found and never leaks its content.
10. Chat posting stays within rate limits during a synthetic burst, dropping rather than
    queueing.
11. **Killing the Twitch connection entirely leaves the broadcast pipeline unaffected** —
    verdicts, bubbles and the overlay all continue.
12. On a non-Affiliate channel, polls disable cleanly at session start and chat still works.
13. Audience accuracy is computed correctly across a fixture session, excluding cancelled,
    vetoed, tied and zero-vote polls.
14. The final tally reaches the overlay and the recap.

### Fixtures required

- **A scripted session with known claim timings**, for verifying scheduler accuracy
  against a real delayed stream.
- **A burst fixture** — dense verdicts in a short window — to confirm drop-not-queue
  behavior for both polls and chat.
- **A non-Affiliate test channel**, to verify graceful degradation.
