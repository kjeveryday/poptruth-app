# Streaming a debate to Twitch through OBS

How to point PopTruth at a livestream, play the **delayed** video and the **overlay** in OBS,
commentate over it, and send it to Twitch. Read it once top to bottom before the first run.

> To analyse a debate without broadcasting it, use the app instead: see the README. None of this is needed.

> **Status: written without ffmpeg, OBS or a real stream available to test against.** Every
> command line, every OBS field name and every number below is the design, not an observed
> result. The first rehearsal (section 6) is the test; expect to adjust `--lead-in` and maybe
> one OBS setting. Section 9 lists exactly what has never been run.

---

## 1. What is happening (so the settings make sense)

```
 livestream ──► ONE ffmpeg process ──► audio ──► PopTruth analysis        (right now)
                       │                              │
                       │                              ▼
                       │                  cards · transcript · research
                       │                       held until the delayed
                       │                       audience reaches them
                       ▼                              │
                  video, held 45 s                    ▼
                       │                       OBS Browser Source
                       ▼                              │
              OBS Media Source  ──────────►  OBS scene  ──► Twitch
```

- The audience watches the video **45 seconds late**. That gap is what gives the fact-checks
  time to be researched and still land on the moment they are about.
- OBS's own delay filters do not go that high, so PopTruth does the delaying **before** OBS.
  A small local web server hands OBS a video stream that is exactly *N* seconds behind.
- **One ffmpeg process** reads the source. The audio it decodes goes to the analysis at once; the
  same process copies the video to the delay buffer. One process means one clock, so the cards
  cannot drift away from the speech over a long event.
- Cards, the transcript ticker and the "researching…" strip are all held to the same delay and
  appear when the delayed audience reaches that moment. A card the operator vetoes, or whose
  track is killed, while it is still waiting never appears at all.

**Consequence for you, the commentator:** your microphone is live, but the video is 45 seconds
behind the real event. Commentate on what the *audience* is seeing — watch the OBS preview (or the
relay URL in VLC), not the original stream. If you react to the original you will be talking about
things the audience has not seen yet. Mute or close the original stream.

---

## 2. Install

```bash
brew install ffmpeg
brew install yt-dlp       # only if the source is a YouTube page
brew install streamlink   # only if the source is a Twitch page
```

A direct media URL (an `.m3u8`, an `rtmp://` address) or a local file needs only ffmpeg. PopTruth
checks for all of this at launch and stops with a message naming what is missing.

You also need OBS Studio, and a Deepgram key and an Anthropic key in `../.env` (the same file the
rest of the project uses; PopTruth reads it, you never export keys in the shell).

---

## 3. Start PopTruth

From the repo root:

```bash
# a Twitch or YouTube page
./scripts/live-stream.sh https://www.twitch.tv/SOMECHANNEL

# a direct stream
./scripts/live-stream.sh https://example.com/live/index.m3u8

# a local video file — rehearse the whole chain with no live event
./scripts/live-stream.sh ./debate.mp4
```

Everything after the first argument goes to `main.ts`, so you can add `--title "…"`,
`--roster "Moderator:moderator,Avery,Al-Noor"`, `--delay 60`, `--lead-in 0.5`, `--retriever
fixture` (no search cost while you rehearse). **Check `--roster` order before you go live** —
speakers are bound to roster entries in the order they first speak (see `main.ts`). That order
is only a first guess: it is corrected from what is said (a voice giving its own name, or a
voice presenting the candidates by name, which is the moderator), and the control page's
"Who is who" panel shows, per voice, whether its name rests on anything more than order. A
name marked "matched by order only" is the one to check against the video. When the moderator
names someone just before a different voice starts and the order guess disagrees, the page
offers a one-click "Voice 1 is X" swap; nothing moves until you click it.

Two more flags help the speech recogniser with names: `--keyterms "Harbor County,Clean Water
Act"` adds words to bias recognition toward (roster names and a dossier's names and offices are
sent automatically; Deepgram Nova-3 only), and `--alias "Al Nour=Al-Noor"` (repeatable) records
a spelling the recogniser was seen to produce for a roster member. Aliases are for matching
only; the transcript is never rewritten.

Other ways in:

| You have | Use |
|---|---|
| A stream someone else publishes | `--source url --url …` (above) |
| You want to push the stream in yourself | `--source rtmp` — prints `rtmp://127.0.0.1:1935/live/<key>`; publish to it from another encoder |
| A recording | `--source url --url ./file.mp4` (paced at real time, ends the session at the end) |

The banner prints, among other lines:

```
source      url (watch-page: https://www.twitch.tv/…)
air delay   45s (lead-in 0s)
video relay http://127.0.0.1:7783/delayed.ts  <- OBS Media Source input
overlay     http://127.0.0.1:7781/
operator    http://127.0.0.1:7782/
```

Those three URLs are what OBS needs. (`--delay 0` turns the delay and the relay off; a `file`
source defaults to 0 because nothing delays its video.)

The delayed video starts flowing **45 seconds after the first audio arrives.** Until then the relay
URL has nothing to send. That is expected — see "Order of operations" below.

---

## 4. OBS: the delayed video

1. **Sources → + → Media Source.** Name it `Debate (delayed)`.
2. **Untick** *Local File*.
3. **Input:** `http://127.0.0.1:7783/delayed.ts`
4. **Input Format:** `mpegts`
5. Set:
   - *Network Buffering*: **1 MB** or the minimum. OBS buffers network media; every megabyte is
     extra delay on top of the 45 s, and shows up as cards appearing *early* (section 7).
   - *Reconnect Delay*: **2 s** (so OBS rejoins by itself if PopTruth restarts).
   - *Close file when inactive*: **off**.
   - *Restart playback when source becomes active*: **off**.
   - *Use hardware decoding*: on if your machine has it (fine either way).
6. Right-click the source → **Transform → Fit to screen** (or leave it full-frame, see section 5).
7. In **Audio Mixer** the source's own audio is the debate. Leave *Audio Monitoring* on **Monitor
   Off** unless you are wearing headphones and want to hear what the audience hears (you should —
   it is what you are commentating on).

If the source stays black: it is probably the first 45 seconds (nothing sent yet), or the stream
is not up. `curl http://127.0.0.1:7783/status` shows what the relay is holding.

---

## 5. OBS: the overlay and the scene layout

1. **Sources → + → Browser Source.** Name it `PopTruth overlay`.
2. **URL:** `http://127.0.0.1:7781/` (the `overlay` line in the banner).
3. **Width 1920, Height 1080.** Leave *Custom CSS* as it is — the page is already transparent; do
   not add a background colour.
4. **Untick** *Shutdown source when not visible* and *Refresh browser when scene becomes active*.
   (The page keeps a connection open; if you do refresh it, it re-syncs what is on screen.)
5. In the source list the **overlay must be above the video.** Canvas: **1920 × 1080** (Settings →
   Video, base and output).

**Where a webcam fits.** The overlay is designed over a full-frame 1920×1080 video, so keep the
delayed video full-frame and put the camera on top of it, *below* the overlay in the source list.
Nothing the overlay draws assumes where anyone stands: it uses two fixed areas at the edges of the
frame and one band low in the middle, and never anything above the frame's vertical midline except
the logo and the scoreboard. In the default (solo) layout:

| Overlay element | Where (1920×1080) |
|---|---|
| Logo and LIVE | top-left, from (96, 54) |
| Scoreboard | top-right, right edge x 1824, from y 64, about 410 px wide; it grows downward, never toward the centre |
| Research chip | top-left under the logo, from y 138 (only while a check is running) |
| **Every pop-up** (verdict, correction, rhetoric, claim rate, history) | one band, x 620 to 1806, y 550 to 880: two slots side by side, 582 px each |
| Transcript ticker | one line, x 620 to 1806, y 905 to 964 |
| Audience poll (when polls are on) | over the pop-up band while it runs |

**The webcam box.** Put a 480×270 camera at **x 96, y 690** (bottom-left): the band starts at x 620
and never covers it. Anywhere else is fine as long as it stays out of x 620 to 1806 and y 550 to
970, and out of the top-right scoreboard block. Everything stays inside the title-safe area
(x 96 to 1824, y 54 to 970), so Twitch's player controls and title overlay never cover it. Load the
overlay in a browser with **`http://127.0.0.1:7781/?demo=1`** (it loops through every element, no
pipeline needed; add `&scenario=worst` for the heaviest cards held still) and check your camera
against it.

The **companion** layout (the video shrunk to the left 64%) puts a solid panel on the right 36%: the
scoreboard sits on the panel and the two pop-up slots stack in its lower part.

**Microphone:** Sources → + → **Audio Input Capture** → your mic. Watch its meter in the Audio
Mixer; it should peak in the yellow. Your mic is not delayed, and it should not be: you are
speaking now, about what the audience is seeing now.

---

## 6. Rehearse before streaming (do not skip)

Use **Start Recording**, not Start Streaming, for the rehearsal. It exercises everything except
Twitch.

### Order of operations

1. Start PopTruth (section 3). Wait for the banner, then for the first transcript lines.
2. Start the OBS sources. The Media Source can be added at any time; the video appears once the
   stream has been running **45 s**.
3. When the delayed video is playing, **Start Recording**.
4. When you are happy, repeat with **Start Streaming**.

### Check 1 — is the video really 45 s behind?

The simplest honest test uses your own camera and a clock, so there is nothing to guess:

```bash
# Terminal 1 — PopTruth listening for your camera (prints an rtmp:// URL with a one-off key)
./scripts/live.sh --source rtmp --asr deepgram --retriever fixture

# Terminal 2 — list your capture devices, then publish camera + mic to that URL
ffmpeg -f avfoundation -list_devices true -i ""
ffmpeg -f avfoundation -framerate 30 -video_size 1280x720 -i "0:0" \
  -c:v libx264 -preset veryfast -tune zerolatency -g 60 -c:a aac -f flv \
  "rtmp://127.0.0.1:1935/live/<the key from the banner>"
```

(`"0:0"` is video device 0, audio device 0 — use the numbers the listing shows for yours.
`live-stream.sh` is for pulling a URL; pushing in yourself uses `live.sh` directly.) Hold a phone with a **running stopwatch** in front of the camera,
next to your screen. In OBS the delayed video should show the stopwatch **45 s lower** than the
phone you are holding, give or take a second. If it is off by more than two seconds, note the
number and tell whoever is looking at this.

### Check 2 — do the cards and the transcript line up with the speech?

The transcript line for an utterance is released when the delayed audience reaches the **end** of
that utterance. Speak a sentence into the test stream (or watch a recorded debate): the line should
appear **as the speaker finishes the sentence** in the delayed video.

| What you see | Meaning | Fix |
|---|---|---|
| Line appears before the speaker finishes | Video is later than the cards (OBS buffering, decode lag) | `--lead-in 1` (increase until it lines up) |
| Line appears seconds after | Cards are later than the video | `--lead-in -1` |
| About right | Done | — |

`--lead-in` is seconds added to every release time: positive shows things later, negative earlier.
Expect a value within about ±2 s of zero; if you need more, something else (usually OBS's network
buffer) is wrong.

### Check 3 — is 45 s enough?

While a live event runs, once a minute PopTruth prints a line:

```
[air] 12 cards held · 11 on time · 1 late (max 3.2s) · 0 cancelled before air · 1 waiting
```

and a `[air] card … cleared N s after its moment` line for each late one. **A late card appeared
on screen after the audience had already moved on.** A few is normal for a slow web search; more
than a handful per hour means raise `--delay` (60 or 75) — and remember the video relay holds
that much memory, so only as much as you need. The same numbers are at
`http://127.0.0.1:7781/air-timing` and the video relay's at `http://127.0.0.1:7783/status`
(`./scripts/relay-status.sh` prints both).

### Check 4 — speaker labels

Within the first minutes, confirm each card names the right person. Binding is by the order
people first speak. If they are swapped, fix them from the operator console
(`http://127.0.0.1:7782/`). **If PopTruth ever prints `ASR reconnected … CHECK SPEAKER LABELS` (or
the console shows an `asr.diarization` alert), check the labels again straight away:** after a
speech-recognition reconnect the recogniser renumbers its speakers, and PopTruth cannot tell which
number is now whom. The alert stays until you reassign or confirm a speaker.

---

## 7. Streaming to Twitch

1. OBS **Settings → Stream → Service: Twitch**. Either *Connect Account*, or paste your **stream
   key** from your Twitch dashboard (Creator Dashboard → Settings → Stream).
   **You enter the key yourself, in OBS only.** Do not put it in `.env`, in a script, in a chat
   with an assistant or in a screenshot.
2. **Settings → Output:** a 1080p30 (or 720p30 if your upload is weak) video bitrate of 4.5–6 Mbps,
   audio 160 kbps. Twitch's current limits are on its own help pages.
3. Do the rehearsal (section 6) first.
4. **Start Streaming** only once the delayed video is already playing in the preview.

---

## 8. Ending

1. Press **Ctrl-C once** in the PopTruth terminal when the event is over. It stops reading the
   source, lets the speech recogniser hand back the last seconds, records everything, and then —
   because the audience is 45 s behind — **keeps the overlay and the video relay running until the
   last 45 s have been shown.** It prints `draining up to 45s of delayed output`.
2. **Do not stop OBS until that finishes.** When the relay closes, the Media Source ends by itself.
3. Then Stop Streaming.

A second Ctrl-C skips the drain (the last seconds are lost to the audience). The operator
console's **Reset** also skips it, because it means "start over".

---

## 9. What has never been run

Be exact about it, because the first live event is the first real test of most of this:

- **ffmpeg:** the argument lists (`-re`, `-reconnect`, the second `pipe:3` MPEG-TS output,
  `-output_ts_offset`, the muxer flags) are unit-tested as strings and the process state machine
  against a fake child. No real ffmpeg has accepted them. If ffmpeg rejects an option on your
  version, the PopTruth terminal shows its last error lines in the `degraded` message.
- **A real stream:** HLS, RTMP and YouTube/Twitch pulls, and `yt-dlp` / `streamlink` output
  parsing, are tested with fakes only.
- **OBS Media Source over HTTP MPEG-TS:** whether OBS joins a stream that starts mid-GOP cleanly,
  how long it waits for the first byte, and whether *Input Format `mpegts`* is the right setting.
  If the video stays black after 60 s and `curl http://127.0.0.1:7783/status` shows
  `clients: 1` and `buffered_s` near the delay, the bytes are flowing and OBS is not decoding them —
  open `http://127.0.0.1:7783/delayed.ts` in VLC to confirm the stream itself is fine.
- **Source dropouts:** the silence padding and the video timeline offset after an ffmpeg restart
  are tested as logic; how OBS reacts to the timestamp jump is not.
- **Deepgram:** the reconnect offset, speaker splitting and last-words flush are tested against a
  fake socket that behaves as Deepgram's documentation says. A real 30-minute run with a forced
  disconnect has not been done.
- **Sync accuracy:** the design puts both outputs on one process, so the residual skew should be
  well under a second. Nobody has measured it. Section 6, check 1 is how.

## Scenes and Twitch chat

**Scenes.** The operator page has Starting soon / Live / Be right back / Recap buttons. They
send a `scene` message to the overlay page, which covers the frame with the matching slate.
Checking and the record carry on in every scene; a card whose moment comes while a slate is up
is not shown, and the record marks it as never seen by the audience. The recap comes up by
itself when the session ends, after the delayed audience has reached the last claims.

**Chat bot (chat only, no polls).** `--twitch` needs `TWITCH_OAUTH_TOKEN` (bare token, scopes
`chat:read chat:edit`), `TWITCH_CLIENT_ID` and `TWITCH_CHANNEL` in `.env`; it names whichever is
missing and exits. `!sources <N>` answers only for a card the delayed audience has already seen,
and stops answering for one that is pulled. `!log` replies with `--public-log-url` (the viewer-facing
`/log/public/` address); unset, it says the log is not public yet. Nothing here has run against a
real channel.
