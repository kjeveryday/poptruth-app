# PRD — Broadcast Overlay *(modification)*

**Status:** Ready for build
**Depends on:** Producer controls · Verdict track · Rhetoric track · Context track · Session record · Twitch channel
**Blocks:** nothing

Read `CLAUDE.md` first.

**This is a modification.** The working implementation is
`realtime-factcheck/src/content/overlay.js` and `overlay.css` — roughly 900 lines of JS
and 650 of CSS. Read them first. The card rendering, verdict colouring, source links and
bias pills all port; the container they live in does not.

---

## 1. Purpose

Render everything the audience sees.

The overlay stops being a draggable panel injected into a web page and becomes a **full-
frame page loaded as an OBS Browser Source**. That single change invalidates most of the
chrome around the cards while leaving the cards themselves largely intact.

It renders and it animates. It makes no decisions — what appears has already been decided
by the policy engine.

---

## 2. The context change

| | Extension | Broadcast |
|---|---|---|
| Host | Injected into YouTube/Jubilee | Standalone page in OBS |
| Transport | `chrome.runtime.onMessage` | WebSocket |
| Audience | One person, close to a monitor | Thousands, across a compressed stream |
| Interaction | Draggable, resizable, clickable | **None.** Baked into video. |
| Persistence | Scrollback | Nothing scrolls back — if it's missed, it's gone |

The interaction column is the consequential one. **Nothing on screen can be clicked.**
Every affordance in the current overlay that depends on a pointer is dead weight.

---

## 3. What ports

| Element | Notes |
|---|---|
| `colorForVerdict()` | Verdict-to-colour mapping. Scale up, keep the semantics. |
| Card structure | Badge, claim, explanation, sources. Sound layout. |
| `escapeHtml()` | Keep. Model output goes into the DOM. |
| Source links + `annotateBias()` | Bias pills stay. Links become non-clickable text — see §5.4. |
| Timestamp display | Now driven by `media_ts` from the envelope. |
| Verdict colour vocabulary | The five values and their colours are established. |

---

## 4. What is deleted

All of this exists to serve a single viewer at a desk and has no meaning in a broadcast.

| Deleted | Why |
|---|---|
| `makeDraggable()` | Nothing moves. The layout is composed, not arranged. |
| Settings drawer, panel/font size controls | The operator sets composition, not the viewer. |
| `#rtfc-close` button | The overlay does not close itself. |
| Speaker confirmation banners | Roster binding moved to the producer console. |
| `renderSpeakerEditor()`, chip editing | Producer console. |
| Transcript collapse toggle | Composition decision, not a runtime one. |
| `verdictFilter` setting | Filtering is the policy engine's job now. |
| `pendingCards`, `pendingCardTimes`, 90 s expiry | Nothing airs before its panel completes. No pending state exists. |
| `findPendingCard()`, fuzzy card matching | Same. |
| `seekVideo()`, click-to-seek | Nothing is clickable. |
| `exportPDF()` and `session-export.js` | The recap is server-side, from the session record. |
| Lexical/conviction rows, `buildLexicalRows()` | Removed per `prds/verdict-track.md` §4.1. |
| `chrome.*` calls | Replaced by WebSocket. |

That is most of `overlay.js`. What remains is card rendering — which is the part worth
keeping.

---

## 5. What is added

### 5.1 Layout

1. A full-frame composition at 1920×1080, transparent background, designed for OBS.
2. **Title-safe margins.** Content stays clear of the edges — streams get cropped and
   overlaid by platform chrome.
3. Type sized to survive stream compression and be readable on a phone. The current
   13–14px card text is roughly half what a broadcast needs.
4. Regions: verdict cards, scoreboard, context bubbles, transcript ticker, research feed,
   poll strip, avatar. Composition is fixed per layout mode, not draggable.
5. Layout mode arrives over the WebSocket (`solo` / `companion`) and the page recomposes
   rather than leaving a hole where the video was.

> **Implementation note (owner decisions, 2026-10-13) — where the built overlay deliberately differs from this PRD.**
>
> - **Layout (supersedes rule 4's regions as screen areas).** Every pop-up (verdict, correction, rhetoric, claim rate, history)
>   appears in ONE band in the lower-middle of the frame; nothing pops up above the vertical midline (y 540) or in side columns.
>   The scoreboard is top-right (grows downward only), the logo top-left, the ticker one line under the band. Nothing depends on
>   where a speaker stands: no tails pointing at a podium, no left/right-by-speaker, no fixed face zone. The region *names*
>   (verdict, rhetoric, context, ...) remain on the wire for kill/revive and `limits`; they share the band. Map and numbers:
>   `design/concepts/A-HANDOFF.md`, "Layout override (owner, 2026-10-13)".
> - **Capacity (supersedes rule 13).** The band holds `POPUP_CAPACITY = 2` pop-ups at once, all kinds together, and the operator
>   can keep one card up (`MAX_PINS = 1`); with a pin, one unpinned card still fits beside it. `REGION_CAPACITY` is now verdict 2,
>   rhetoric 1, context 1 as per-region ceilings inside that cap (`server/src/overlay/types.ts`; composer and page apply the same
>   rule, and the `limits` message carries `popup_limit`).
> - **Entrances are identical for every verdict (supersedes rules 6 and 7).** `FALSE` does not land harder than `TRUE`: a harder
>   entrance for one named person is a punishment animation. Verdict meaning rides on the sticker (silhouette, glyph, word, colour).
>   `split` is a half-ring sticker plus three verdict-glyph tiles; `aired_marked` is a dashed bubble and a `PROVISIONAL` tag.
> - **No explanation on the card face (supersedes the card structure in section 3).** The face carries the speaker, a 3-6 word
>   claim label, the verdict sticker, the source's own verbatim quote with the publisher's mark, the card number, time said, and
>   glyphs. Model-written explanations, summaries, confidence and lens names are not shown on the overlay; the log page shows
>   them behind a "?". The highlighted figure in the quote is mechanical (a number present in both claim and quote).

### 5.2 Verdict-driven animation

6. Verdict state drives motion. `FALSE` does not enter the way `TRUE` does.
7. Each verdict maps to an entrance, a hold, and an exit. Weight and speed carry meaning
   before the text is read.
8. `split` outcomes get a distinct treatment showing the disagreement rather than a single
   verdict badge.
9. `aired_marked` items — the uncertainty band — carry a visible treatment that reads as
   provisional without being illegible.
10. Respect `prefers-reduced-motion` for the browser-source page itself; the composited
    output is unaffected.

### 5.3 Cards auto-expire

11. Every card has a lifetime and leaves on its own. Nothing accumulates.
12. Lifetime scales with reading time — a long explanation stays longer.
13. Maximum concurrent verdict cards is **3**. A fourth pushes the oldest out early.

### 5.4 Sources without clicks

14. Source publisher names and bias pills render as text. Do not render underlined
    pseudo-links — they invite clicks that cannot happen.
15. Each aired claim shows a short sequential id matching the one the Twitch chat bot
    uses, so a viewer can type `!sources 14`.

### 5.5 Scoreboard

16. Persistent per-speaker tally, read from the session record's scoreboard view.
17. Updates animate the delta rather than snapping, so a change is noticeable.
18. Reflects vetoes — a vetoed verdict decrements the tally visibly.

### 5.6 Context bubbles

19. Distinct visual treatment from verdict cards. A background fact must not be mistaken
    for a verdict about a claim.
20. `record_context` and `topic_context` are visually distinguishable.
21. Bubbles never occupy the verdict region.

### 5.7 Live research feed

22. A low-profile strip showing pipeline activity: `searching…`, `4 sources`, `judging…`.
23. Driven by pipeline stage events, not invented client-side.
24. This is what fills the gap between a claim being heard and its verdict appearing.

### 5.8 Poll strip

25. Renders poll state from the Twitch component: open with a countdown, then the audience
    split, then the verdict reveal.
26. The reveal is the payoff beat — the verdict card enters as the split is shown.

### 5.9 Transcript ticker

27. Live transcript from the interim channel, low prominence.
28. Suppressed utterances render visually marked, not hidden — a gap is more confusing
    than a marked span.

### 5.10 Retraction

29. On veto, the card animates out deliberately. **It must not read as a glitch.**
30. Retraction is distinguishable from expiry — one is a decision, the other is time.

### 5.11 Kill states

31. `killTrack` clears that track's region and stops new items there. Other regions
    continue.
32. `killAll` clears to a resting state: scoreboard and branding only, no cards.
33. Kill rendering must not depend on any track being healthy.

---

## 6. Behavior

1. Connect to the WebSocket at load and reconnect indefinitely with backoff.
2. On reconnect, request current state and reconcile — do not replay missed cards. A card
   from 90 seconds ago has no place on screen now.
3. Render only what the policy engine cleared. **The overlay applies no filtering of its
   own** beyond region capacity.
4. Every timestamp shown derives from `media_ts`, never `emitted_at`.
5. On `speaker.reassigned`, re-label affected on-screen cards in place.
6. Unknown event types are ignored silently. The overlay is forward-compatible by
   default — a new track shipping before the overlay knows about it must not break the
   broadcast.

---

## 7. Edge cases

| Condition | Behavior |
|---|---|
| WebSocket drops mid-event | Keep current cards, let them expire naturally, reconnect quietly. No error state on screen. |
| Reconnect after a long gap | Reconcile scoreboard and layout. Do not replay cards. |
| Four verdicts within a second | Show 3, oldest exits early. Never stack beyond capacity. |
| Verdict and bubble arrive together | Both render; separate regions, no contention. |
| Veto for a card already expired | No-op on screen. Scoreboard still decrements. |
| Explanation exceeds card space | Truncate at a sentence boundary. Never scroll — nothing scrolls in broadcast. |
| Speaker has no roster name | Show the generic label. Never render a raw diarization id. |
| Poll open when a veto cancels it | Clear the poll strip immediately. |
| `killAll` with cards mid-animation | Cancel animations, clear immediately. Speed over grace. |
| Layout mode changes mid-event | Recompose without dropping current cards. |
| Session ends with cards on screen | Let them expire, then show the end-of-session summary. |

---

## 8. Constraints

| Constraint | Value |
|---|---|
| Resolution | 1920×1080, transparent |
| Sustained frame rate | 60 fps with 3 cards animating |
| Event to first pixel | ≤ 200 ms |
| Kill to cleared | ≤ 1 s |
| Memory over a 3-hour session | Bounded — no unbounded DOM growth |
| Interactivity | **None.** No pointer, no keyboard, no scroll. |

OBS Browser Source is Chromium, so modern CSS and JS are available. The transparent
background must composite cleanly — no opaque backdrop behind the page.

---

## 9. Model interaction

**None.** The overlay renders what it is given.

---

## 10. Acceptance

1. Loads in OBS as a Browser Source with a clean transparent background and correct
   title-safe margins.
2. Sustains 60 fps with three cards animating, a bubble, and a live ticker.
3. Verdict cards are legible on a phone at Twitch's default quality. **Verify on a real
   compressed stream, not a local render.**
4. Each verdict value has a visually distinct entrance; `split` reads as disagreement, not
   as a single verdict.
5. `aired_marked` items are visibly provisional while remaining readable.
6. Cards expire automatically; nothing accumulates over a 3-hour session, and memory is
   flat at the end.
7. A veto animates out as a deliberate retraction and decrements the scoreboard.
8. `killTrack` clears one region and leaves the others running; `killAll` reaches the
   resting state within 1 s.
9. A WebSocket drop and reconnect produces no visible error state and does not replay
   stale cards.
10. **An unknown event type is ignored without breaking the page.**
11. Every displayed timestamp matches `media_ts` and aligns with the delayed stream.
12. Layout mode changes recompose the frame without dropping live cards.
13. A `speaker.reassigned` correction re-labels on-screen cards in place.
14. **No element in the rendered page responds to a pointer.**

### Fixtures required

- **A recorded event bus stream** to replay against the overlay for pacing and layout
  work without needing a live pipeline.
- **A burst fixture** — four verdicts inside a second — for capacity behavior.
- **A compressed-stream capture** at Twitch's default bitrate, for legibility review.
- **A kill and veto sequence** for verifying both animate correctly under load.
