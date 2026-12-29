<p align="center"><img src="brand/logo.svg" width="330" alt="PopTruth"></p>

Give PopTruth a debate and it checks the factual claims as they are said. Each rating pops up over the
video with the source's own words. It runs on your computer.

![The overlay on an illustrated debate stage. Two cards rate two claims, FALSE and MISLEADING, each quoting its source.](brand/hero.png)

*The real overlay, playing a made-up debate between made-up people.*

## Quick start

1. Install [Node.js](https://nodejs.org/) 22.6 or newer, then:

   ```bash
   git clone https://github.com/kjeveryday/poptruth-app
   cd poptruth-app
   npm start
   ```

   On a Mac you can double-click `PopTruth.command` instead of typing `npm start`.
2. Your browser opens <http://127.0.0.1:7780/>. The first time, paste in your two keys.
3. Pick a recording, or share the browser tab a live debate is playing in. Press Start.

Add the speakers' names to get names on the cards. For an older recording, set the date it took place, so
claims are checked against that time.

## What you need

| | |
|---|---|
| **Anthropic key** | Finds and checks the claims. [Get one](https://platform.claude.com/) |
| **Deepgram key** | Turns speech into text. [Get one](https://console.deepgram.com/) |
| **For recordings** | Nothing extra on a Mac. Windows and Linux need [ffmpeg](https://ffmpeg.org/). |
| **For live debates** | Chrome or Edge, to share a tab |
| **Money** | About $12 per hour of debate for Anthropic, going by one 18-minute run, plus Deepgram's own charge. A spending limit is built in. |

## What it does

- Rates claims TRUE, SUBSTANTIALLY TRUE, MISLEADING or FALSE. When its three checks disagree, the card says SPLIT.
- Needs two independent sources, each with a supporting quote, or one strong one: an official record, a
  wire service or a certified fact-checker. With less than that, the claim is listed as not rated.
- Never uses a site on the [blocked list](docs/source-blocklist.md). You can also limit it to an
  [approved list](docs/source-allowlist.md), which is still a draft and gives far fewer ratings.
- Keeps the whole transcript, with every rating under the line it is about.

![The log page: a transcript with a TRUE rating under one line, its source quote and links.](brand/log-page.png)

It does not rate opinions, predictions or promises, and it does not catch every claim. **No rating does not
mean true.**

## Limits

- One five-minute run has been graded by a person: 6 ratings, 4 right, 2 unsure, none wrong. That is too
  few to say how accurate it is. Check the sources before you repeat a rating.
- It has never run on a live broadcast.
- A recording is checked at normal speed, so an hour takes an hour.
- English only. Tested only on macOS.

## Privacy

- Your keys are saved in a file called `.env` on your computer. Git ignores that file. Each key is sent only
  to the company it belongs to.
- Recordings and logs stay on your computer.
- The debate's audio goes to Deepgram to be transcribed. The text goes to Anthropic to be checked, which
  includes web searches.

## Credit and licence

PopTruth is built on [InTruth](https://github.com/rpanigrahi222/intruth-factcheck) by Risha Panigrahi, a
browser extension that fact-checks live speech.

Free for personal, educational and research use. Commercial use needs the author's written permission. If
you share it or use it in public, credit the author and link to the original repository. The full terms are
in [LICENSE](LICENSE).
