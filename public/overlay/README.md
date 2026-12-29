# PopTruth broadcast overlay

`index.html` / `overlay.css` / `overlay.js` / `demo.js` — the full-frame page loaded as an OBS Browser
Source that the Twitch audience actually sees. Plain HTML/CSS/JS, no build step, no frameworks, no CDN.
Read `prds/broadcast-overlay.md` and `design/concepts/A-HANDOFF.md` ("Direction A", plus the layout
override of 2026-10-13) first; this file covers what is specific to the page.

The overlay renders what the WebSocket sends and animates it. It makes **no decisions**: everything that
reaches it has already cleared the policy engine. The wire protocol is `server/src/overlay/types.ts`.

**Standing rule (owner): show, don't tell.** The face of a card carries only what is *shown*: the speaker
(name and avatar chip), a 3-6 word claim label, the verdict sticker, the source's own verbatim quote with
its publisher's mark and date, the card number (`!sources 14`), the time said, numbers and glyphs. Model-
written explanations, rhetoric summaries, context detail, confidence and lens names are never put on the
overlay (the page never reads `payload.explanation`; the log page shows them behind a "?"). `UNVERIFIABLE`
never appears. The overlay has no hover (it is composited video), so nothing relies on one.

## Layout (1920×1080)

One pop-up zone, no assumption about where anyone stands.

| Region | Box | Holds |
|---|---|---|
| Logo + LIVE | x 96, y 54 | brand |
| Scoreboard | right edge x 1824, y 64, 410 wide, grows downward | per speaker: check-disc glyph, held-up number, `/settled`, a pip per claim, a half-ring glyph + count for provisional and split |
| **Band** | x 620 to 1806, y 550 to 880 | **every pop-up**, two slots of 582 px, bottom-anchored |
| Ticker | x 620 to 1806, y 905 to 964 | one line, the end of the speaker's line |
| Webcam | 480×270 at x 96, y 690 | not covered |
| Title-safe | x 96 to 1824, y 54 to 970 | nothing is drawn outside it |

Nothing pops up above y 540 (the midline). The tokens that define this are the `:root` block at the top
of `overlay.css` (`--band-*`, `--slot-*`, `--ticker-bottom`); `BAND_H` in `overlay.js` must match
`--band-h`.

**Capacity.** The band shows `POPUP_CAPACITY = 2` pop-ups at a time, all kinds together, and the operator
can keep one up (`MAX_PINS = 1`); with a pin one unpinned card still fits beside it, so the worst case is
two cards. Per-region ceilings are verdict 2, rhetoric 1, context 1 (`REGION_CAPACITY`, kept so kill and
revive stay per track). The composer (`server/src/overlay/composer.ts`) and the page apply the same rule,
oldest unpinned first across all regions, and the `limits` message carries `popup_limit` so the page need
not re-derive it. `server/src/overlay/page-agreement.test.ts` fails if the constants in `types.ts` and
`overlay.js` drift. A fresh card takes a free slot (the central one first); a leaving card is lifted out
of flow, so nothing else ever moves.

**Fit.** The band is 330 px tall. A card stays short by construction (label clamped to two lines, the
receipt quote cut server-side to about 84 characters around the highlighted figure and clamped to two
lines, variant chips on the top edge, the previously-checked pill on the bottom edge). A card that would
still not fit tightens in two measured steps (`.dense`, `.dense2`).

**Companion layout.** The right 36% (700 px) is a solid panel (the video is smaller); the scoreboard sits on it and
the two slots stack in its lower part. It is the one place a pop-up is above y 540, because the panel is
not video. Switching layout never moves a card in the DOM.

## Components

All pop-ups share `<div class="card k-{verdict|rhetoric|rate|bubble}" data-v data-col>`.

- **Verdict card**: sticker (silhouette + glyph + word), claim label, `who` row (avatar, name, `⏱ time`,
  `!sources N`), the receipt slip (mark, publisher, date, quote with the mechanically highlighted figure; a
  headline receipt, `receipt.headline`, is set upright without quote marks and tagged HEADLINE).
  Variants: **provisional** (dashed bubble, hatched sticker, `PROVISIONAL` tag with a one-bar meter),
  **split** (half-ring sticker, `SPLIT`, three verdict-glyph tiles), **previously fact-checked** (a pill
  with the checker's mark and their rating in quotes; dashed with an hourglass when stale),
  **correction** (old sticker struck, arrow, new sticker; `↻ #original` and a gear or person glyph),
  **pinned** (yellow outline and a pin badge), **retracted** (greyed, struck, a hatched `RETRACTED` badge,
  a hold of 900 ms or 1400 ms in reduced motion, then a short slide out toward its own side).
- **Rhetoric card**: two quote blocks, the earlier statement first, each with its speaker's avatar, name and
  time; a does-not-match disc on the seam. No summary, no technique name.
- **Claim-rate card**: a row per participant, all of them, alphabetical: claims, unsupported, squares.
- **History bubble**: the number leads (a year range, amount, percentage or year taken mechanically from the
  bubble's own text), a noun label, the source's mark and year. Yellow, no sticker, no caption.
- **Scoreboard**: see the table. `held / settled`, where provisional and split claims are in neither number
  and shown as their own glyph count; deltas are glyphs (`+1 ✓`, `+1 ◐`, `+1`, `−1`, `↺`).
- **Slates** (`scene` message): starting soon, be right back, recap (per-speaker scoreboard, large, plus
  corrections and retractions counts). Anything but `live` drops every card the page holds; ticker,
  research, scoreboard and poll messages keep being applied underneath, and the recap follows later
  `scoreboard` messages.

**Entrances are identical for every card and every verdict**: a rise from the base of the band with a small
overshoot (560 ms). Verdict meaning rides on the sticker only, so a FALSE does not land harder than a TRUE.

**Reduced motion** (`prefers-reduced-motion` and `?rm=1`): every entrance and exit is a 160 ms fade, no
transforms, no loops, and the retraction badge holds longer.

## Wire messages the page handles

`hello`, `limits` (with the additive `popup_limit`), `scene`, `card` (`verdict`, `rhetoric` incl. gish
gallop, `context`, `correction`), `retract`, `pin`, `unpin`, `scoreboard`, `ticker`, `research`, `poll`,
`layout`, `kill`, `revive`, `relabel`, `relabel_card`, `session_end`. Unknown message types and card kinds are ignored
silently. Connect order from the server: `hello`, `limits`, `scene` (when not live), `scoreboard`, `poll`,
`kill`s, then the cards still on screen. A card the page already shows is never duplicated by a replay.
A `hello` with a different `session_id` resets the page.

`relabel_card {card_id, slot, roster_id, label}` changes one person on one card (`slot` is `speaker` or
`target`; the name and avatar carry `data-slot`) because the voice that spoke it was bound to someone else.
The server sends it, not `relabel`, which is keyed by the entry a voice left and goes wrong after a swap;
the page still applies `relabel` for an older sender and the demo.

**Unnamed speakers.** A person whose voice is known only by speaking order (no name cue, no producer) is
never shown by name (owner, 2026-10-14). The card arrives with `unnamed: [...slots]` (`speaker`, `target`,
or a history bubble's `subject`) and that slot's roster id null; the page draws the **unnamed chip** — a
dashed ring around the person glyph, no name, no word — and draws it for any `speaker`/`target` slot with
no roster id. `relabel_card` names it in place (the chip flips to initials, the name rises in; a fade under
reduced motion); `relabel_card {..., unnamed: true}` takes a name off. A `ticker` line with an empty
`speaker_label` shows the same chip. `?demo=1&scenario=unnamed` shows both states (and the loop has it at
66 s).

Fields the face uses, all computed server-side (`server/src/overlay/face.ts`, `composer.ts`):

| Card | Fields |
|---|---|
| verdict | `claim_label`, `short_id`, `media_ts`, `receipt {publisher, date, quote, highlight {start,end}, host}`, `marked`, `panel_outcome`, `payload.panel.lens_verdicts`, `payload.prior_check`, `prior_check_host`, `pinned` |
| correction | `claim_label`, `receipt`, `from_verdict`, `to_verdict`, `original_short_id`, `corrected_by` |
| rhetoric | `quoted_span`, `referent_span`, `speaker_roster_id`, `target_roster_id`; gish: `claims_per_minute`, `unsupported_ratio`, `window_s`, `others[]` |
| context | `face {big, label, icon, date, host}` |
| scoreboard | per speaker: `held_up`, `did_not_hold_up`, `provisional`, `marks[{card_number,state,verdict,split}]`, `corrections`, `retractions` |

## Publisher marks

Each source shows its own site's favicon, with a two-letter monogram shown until the image loads (and kept
if it never does). The page asks its **own server** for `/marks/<host>`
(`server/src/marks/mark-service.ts`: fetches `https://<host>/favicon.ico` once, with a timeout, a size cap
and an image-only check, caches it on disk under `server/.cache/marks/` (gitignored), never for a host on
the source blocklist). A card names a host and nothing waits on the image; the composer starts the fetch
the moment the card clears the policy engine, so it is normally cached long before the delayed audience
reaches the card. The overlay makes no network request except to its own server.

## Adding it to OBS

See `docs/OBS-SETUP.md` section 5. In short: Browser Source, URL of this directory served over http, width
1920, height 1080, leave "Shutdown source when not visible" unchecked, no custom CSS, overlay above the
video, webcam 480×270 at (96, 690).

`overlay.js` connects to `ws(s)://<page origin>/overlay/ws`; override with `?ws=ws://host:port/overlay/ws`.
Reconnection is automatic with backoff (500 ms to 15 s) and produces no visible error state.

## Demo mode

- **`?demo=1`**: a scripted loop of about two minutes through the real `dispatch()`. It exercises every
  verdict and its variants (provisional, split, previously fact-checked, correction, pinned, retracted),
  rhetoric, claim rate, both history bubbles, capacity eviction, relabel, the layout switch, kill and
  revive on a region, a poll, the three slates, and session end. Fictional throughout: the Port Alder
  mayoral debate, Rhea Calloway and Mateo Brandt, invented publishers with invented marks (data URIs).
- **`?demo=1&scenario=worst`**: the worst case held still (heaviest cards, a pin, a long ticker line, a
  full scoreboard).
- **`?rm=1`**: reduced motion.

## Visual checks

`design/concepts/_checks/` holds the checks and their stills: `sweep-overlay.mjs` drives the demo in
headless Chrome at exactly 1920×1080 and samples geometry every 0.5 s (nothing above the midline, nothing
over the webcam or outside the title-safe area, scoreboard inside its top-right box, never more than two
pop-ups, no model sentence on the face, console clean, no request leaving the origin);
`shot-overlay.mjs` takes stills. Run a static server on `public/overlay/` (for example
`python3 -m http.server 7791 --bind 127.0.0.1`) and:

```
node design/concepts/_checks/sweep-overlay.mjs http://127.0.0.1:7791/index.html 128 0   # normal motion
node design/concepts/_checks/sweep-overlay.mjs http://127.0.0.1:7791/index.html 128 1   # reduced motion
node design/concepts/_checks/shot-overlay.mjs "http://127.0.0.1:7791/index.html?demo=1&scenario=worst" out 2 dark 1
```

## Still unverified (needs OBS and a real stream)

- Legibility of the 22 px italic serif quote and the 20 px publisher text after Twitch compression, on a phone.
- Sustained 60 fps with two cards animating in OBS's Browser Source.
- The OBS CEF version actually in use (the CSS is kept to what Chromium 103 supports).
- Event-to-first-pixel and kill-to-cleared budgets (the page adds no delay of its own).
- Memory flatness over a real 3-hour session (every timer is cleared on every exit path; nodes are removed).
- True OS-level `prefers-reduced-motion` inside OBS.
