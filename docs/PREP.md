# Preparing for an event

Two things you can do before a debate to make the broadcast better. Both are optional;
the server runs without either.

1. **A dossier** — vetted background facts about each participant, so the context track
   shows facts you have checked instead of whatever a live search turns up.
2. **A Google Fact Check key** — lets the verdict track notice when a claim has already
   been rated by a professional fact-checker.

---

## 1. The dossier

A dossier is one JSON file: the event, the roster, and per participant a list of facts and
(optionally) things they have said before. A worked example with fictional people is in
`server/fixtures/prep/dossier.example.json`; the format is described by
`server/src/prep/dossier.schema.json` (point your editor at it for completion).

### Build it

Start with a scaffold (free, offline, nothing is searched or billed):

```
node --experimental-strip-types scripts/build-dossier.ts \
  --event-title "Riverbend County Executive Debate" --event-date 2026-10-20 \
  --moderator "Moderator" \
  --participant "Jordan Avery:Avery" --participant "Riley Cho:Cho" \
  --out dossier.json
```

The part after the colon is the short name used on screen. **Moderators are written first
on purpose**: the server binds voices to the roster in order, so a debate that opens with
the moderator needs the moderator first. Reorder by editing the file.

Then either write facts by hand, or have a draft proposed:

```
node --env-file=.env --experimental-strip-types scripts/build-dossier.ts ...same arguments... --live
```

`--live` on its own **runs nothing**. It prints how many searches, page fetches and
Sonnet 5 calls it would make and stops. Add `--yes` to run them; that spends money
(Anthropic, plus Serper if `SERPER_API_KEY` is set — otherwise each search is itself a
Sonnet 5 call with web search, and the estimate says so). `--topics a,b,c` chooses what to
research; `--pages n` how many result pages are read per search.

### What the draft is, and is not

A pile of leads. For each person and topic it searches, reads the top result pages, and
asks Sonnet 5 for facts about that person with a **quote copied from the page**. The code
then checks each quote really is in the page and throws away any that is not. Every fact
comes out `"vetted": false`. Nothing marks a fact vetted except you.

The command also prints a "needs your attention" list: facts whose date could not be
determined (these are written as `UNKNOWN`, which fails validation until you fix them),
quotes that were dropped, searches that failed.

### Review it

For **every** fact:

1. Open each source URL.
2. Confirm the `quote` is on the page, word for word, and that it supports the `detail`.
3. Confirm `date` is the date the fact *refers to* (the vote, the filing), not the article date.
4. Make `detail` one plain sentence that documents something. "Voted against the 2021
   spending bill" is a fact; "has a poor record on spending" is not, and the context track
   will reject it.
5. Check `topics` — lowercase slugs like `health-care`. A fact is only shown when the live
   topic overlaps one of its tags, so use the words people actually say.
6. Set `"vetted": true` (and `"vetted_by"` if you want a name on it). Delete facts you do
   not trust.

Optional: `known_claims` records things a person has said before and any existing
fact-checks of them (publisher wording verbatim, in `rating_text`). `bias_rating` on a
source is optional; leave it off unless you have a reason.

### Load it

The loader refuses a dossier that still has unvetted facts, and tells you which. It also:

- removes any source on the [source blocklist](source-blocklist.md), and removes a fact
  left with no source (every removal is printed as a warning);
- fails on any problem in the file, listing all of them with their paths, not just the first.

It does **not** open any URL. It cannot know your quote is genuine; step 2 above is the
only check.

Options when loading (`unvetted`): `refuse` (default), `drop` (skip unvetted facts, for a
half-reviewed file), `include` (rehearsal only; prints a loud warning).

---

## 2. The Google Fact Check key

**What it is for.** The verdict track can ask Google's Fact Check Tools API whether a claim
has already been fact-checked by a publisher (PolitiFact, FactCheck.org, and others that
publish structured fact-checks). A match is passed to the panel as strong evidence and can
be shown on the card as "previously fact-checked by X". It never decides a verdict by
itself, and a lookup that is slow, fails, or is not sure returns no match; the server
behaves exactly as it would without a key.

**It is free.** To get a key:

1. Go to the Google Cloud console (console.cloud.google.com) and create or pick a project.
2. In **APIs & Services → Library**, search for **Fact Check Tools API** and click **Enable**.
3. In **APIs & Services → Credentials**, choose **Create credentials → API key**.
4. Put it in `.env` as `GOOGLE_FACTCHECK_API_KEY=` (see `.env.example`).

Restrict the key to the Fact Check Tools API in the console if you can. It is not as
sensitive as the Anthropic or Twitch credentials, but it is still a key.

If lookups never match: the likely causes are the API not being enabled for the project
(a 403, reported as a `search_error` event, with the key stripped from the message) or the
claim simply not having been fact-checked. Most debate claims have not been.

---

## 3. Running with them

```
node --env-file=../.env --experimental-strip-types src/main.ts --dossier dossier.json
```

- `--dossier <path>` loads the file at startup and prints every loader warning. The roster
  comes from the dossier unless `--roster` is given (then `--roster` wins, and a dossier
  person whose id is not in it is warned about, because their facts would never be used).
  A dossier with unvetted facts is refused with the list of them.
- `--allow-unvetted` loads a half-reviewed dossier by **dropping** the unvetted facts,
  with a warning. There is no flag that includes them on air.
- Dossier facts reach the context track as `prevetted` candidates ahead of live search
  results, for the person the topic reading names. They still have to pass the same
  support, eligibility, balance and repetition checks; a bubble built on one is recorded
  with `prevetted: true`.
- `GOOGLE_FACTCHECK_API_KEY` set: each claim is also looked up as a known fact-check, in
  parallel with the evidence search. Unset: no lookup. `--retriever fixture` uses the
  recorded fixture lookup and never the network. The startup banner shows which is in use.
- A match is evidence for the panel and a "Previously fact-checked by X" line on the card
  and the log. It never sets the verdict.
