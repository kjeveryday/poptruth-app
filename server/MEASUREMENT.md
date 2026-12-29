# Live-API measurement

`src/llm/measure.ts` is the only module in this project that makes real, billed
calls to the Anthropic API. Everything else — 800+ tests across every track —
runs against `FakeLlmClient` with scripted responses. That means several
claims that are stated as fact elsewhere in this repo are, until this harness
has actually been run, **estimates**:

- CLAUDE.md's cache-minimum claims (Haiku 4.5 needs ~4096 tokens, Sonnet 5
  needs ~1024) have never been checked against `usage.cache_read_input_tokens`
  on a real response.
- The panel lens prompts' "1490/1601/1753 estimated tokens" in
  `verdict/panel.ts` is a chars/4 heuristic, never confirmed.
- The fast pass and context-detection prompts' "~398" and "~478 estimated
  tokens" against Haiku's cache floor — the conclusion that they *don't*
  cache — rests on the same unconfirmed heuristic.
- The panel's ≤8s budget for three parallel Sonnet lenses (`prds/verdict-track.md`
  §7) has never been timed against a real response.
- Cost per event hour — ~$6–8/hr for the verdict panel, ~$2/hr (cached) vs.
  ~$16/hr (uncached) for the rhetoric track — has never been measured.

**Until you run this harness, every cache and latency claim in this project is
an estimate, not a measurement.** Running it converts each of the above from
"we think" to "we checked, on `<date>`, and it was `<number>`."

This is a runnable diagnostic, not a test. It is deliberately excluded from
`npm test` and `src/**/*.test.ts` — see `measure.test.ts`'s header for the
offline/online split.

## How to run it

```sh
export ANTHROPIC_API_KEY=sk-ant-...
cd server
node --experimental-strip-types src/llm/measure.ts
```

Without `ANTHROPIC_API_KEY` set, the harness prints an explanation and exits
cleanly (exit code 0) — it never makes a call without a key, and never fails
with a confusing stack trace instead. An `ant auth login` OAuth profile is
**not** picked up here on purpose: the harness requires the env var explicitly
so a run is never silently billed to whatever profile happens to be active on
the machine it's run from.

**Expected cost:** a few cents. Every call uses a trimmed `max_tokens` and a
minimal fixture — the harness prints the actual token totals and total spend
of the run itself at the end, so the cost of running it is never a mystery.

## What it measures

For each real prompt in the system — the three verdict-panel lenses (refute,
sourcing, framing), the verdict fast pass, the context/topic detector, and the
rhetoric detector (if the pipeline is reachable with a minimal fixture) — the
harness:

1. Issues the call **twice**. The first call primes any cache; the second is
   the one that actually proves caching happened.
2. Records wall-clock latency and the full `usage` block, including
   `cache_creation_input_tokens` and `cache_read_input_tokens`.
3. Compares the chars/4 heuristic estimate (`estimateTokens()` in
   `client.ts`, the same function every cache-eligibility check in this
   codebase already uses) against the actual billed input tokens
   (`input_tokens + cache_creation_input_tokens + cache_read_input_tokens`).
4. For the three panel lenses specifically, times the whole
   `SonnetVerificationPanel.run()` call (three lenses in parallel) against the
   PRD's ≤8s budget, and reports wall-clock vs. the sum of the three
   individual lens latencies.
5. Projects a cost per event hour from the measured, second-round (post-cache)
   usage and published Anthropic pricing — see "Pricing used" below.

## Reading the output

The harness prints, in order:

1. **Per-call detail table** — one row per API call, columns: label, round
   (1 = priming call, 2 = cache-proving call), model, latency, estimated
   input tokens, actual input tokens, the ratio between them, cache-read
   tokens, cache-creation tokens, and whether the call errored.
2. **Prompt cache findings** — one line per prompt, showing the estimated
   cacheable-prefix size against that model's cache-minimum floor
   (`CACHE_MINIMUM_TOKENS`), and whether `cache_read_input_tokens` was
   actually non-zero on the second call.
3. **Panel parallelism** — wall-clock vs. sum of the three lens latencies, per
   round, against the 8s budget.
4. **Projected cost per event hour** — per-prompt and total, alongside the
   PRD's own estimates for comparison.
5. **Actual spend of this run** — total tokens and total cost, so you know
   what running the harness itself cost.
6. **A JSON blob** — the full `MeasurementReport` object, formatted for
   pasting directly into `docs/PARKING-LOT.md` items A2, A6, C2, and D4.

## What to do if caching reads zero

A `cache_read_input_tokens` of `0` on the **second** call for a given prompt
is not a bug in the harness — it is the finding. Report it as-is; do not treat
it as an error to retry past. Two outcomes are both fully expected here:

- **The fast pass and context-detection prompts are documented in-code as
  likely NOT to cache** (`fast-pass.ts` and `context/detection.ts` both say
  their prompts are roughly 600–700 tokens against Haiku's 4096-token floor).
  If the second call still shows `cache_read_input_tokens: 0`, that confirms
  the existing code comments — it is not new information about the harness,
  it's a live confirmation of a known gap (`docs/PARKING-LOT.md` D4). The fix,
  if one is wanted, is to make the prompt actually larger (more few-shot
  examples, more explicit criteria) — not something this harness does.
- **The three panel lenses and the rhetoric detector are expected to cache**
  (their prefixes are comfortably over Sonnet 5's 1024-token floor by
  estimate). If one of *these* shows zero on the second call, that is a real
  defect — check for a silent invalidator per
  `shared/prompt-caching.md`'s audit table (a timestamp, an unsorted JSON
  key, a non-deterministic string) in the prompt-building code for that lens.

Either way: the number goes in the report as measured. The harness does not
retry, does not average across runs, and does not decide for you whether a
zero is acceptable — that's a judgment call for whoever reads the report.

## Pricing used

Pricing is a moving target (CLAUDE.md is explicit about this) — the harness
states, in its own output, exactly which numbers it used and as of what date,
rather than letting a stale constant silently drift out of date:

- **As-of date:** 2026-06-24 (the `claude-api` skill's cached pricing table).
- **Sonnet 5:** introductory pricing of $2.00 / $10.00 per million input /
  output tokens applies through **2026-08-31**; standard pricing of $3.00 /
  $15.00 applies after that. `pricingFor()` in `measure.ts` switches
  automatically based on the date the harness is run.
- **Haiku 4.5:** $1.00 / $5.00 per million input / output tokens, not
  time-limited as of the pricing table's as-of date.
- **Cache read / write multipliers:** ~0.1× the input price for a cache read,
  1.25× for a cache write at the default 5-minute TTL (`shared/prompt-caching.md`).
  The harness never requests a 1-hour TTL, so the 2× write multiplier never
  applies here.

**If you are reading this after 2026-08-31**, the Sonnet 5 pricing this
harness falls back to (`SONNET_5_PRICING_STANDARD`) may itself be stale.
Check <https://platform.claude.com/docs/en/pricing> before trusting any cost
figure in a report generated by this harness, and update the constants in
`measure.ts` if the published rates have changed.

## Call-volume assumptions in the cost projection

The projected cost per event hour needs a call-volume-per-hour figure for
each prompt, and only one of those is exact:

| Prompt | Calls/event-hour | Basis |
|---|---|---|
| Context/topic detection | 120 (exact) | `TOPIC_DETECT_INTERVAL_S = 30s` — one call every 30 seconds of media time, always. |
| Verdict fast pass | 120 (assumed) | `WINDOW_SIZE = 4` sentences at a guessed ~8 sentences/minute of continuous debate speech. Not measured. |
| Verdict panel (per lens) | 15 (assumed) | No PRD constant for claims/hour exists. A guess at a moderately fact-heavy debate hour. |
| Rhetoric detector | 30 (assumed, floor) | `TURN_MAX_SECONDS = 120s` is a forced upper bound on turn length, so 3600/120 = 30/hr is a *floor* — real `turn_changed` frequency in cross-talk is unmeasured and likely higher. |

Replace the three "assumed" rows with real numbers the moment a real session's
call counts exist. Until then, treat the total projected cost per event hour
as directionally useful, not as a number to hold anyone to.

## Results — first real run

_Left blank intentionally. Fill this in after the first real run of
`src/llm/measure.ts`, by pasting the JSON blob (or a summary of it) below._

| Prompt | Model | Est. tokens (call 1) | Actual tokens (call 1) | Cached on call 2? | Latency (call 2) |
|---|---|---|---|---|---|
| Fast pass | Haiku 4.5 | — | — | — | — |
| Context detection | Haiku 4.5 | — | — | — | — |
| Panel — refute | Sonnet 5 | — | — | — | — |
| Panel — sourcing | Sonnet 5 | — | — | — | — |
| Panel — framing | Sonnet 5 | — | — | — | — |
| Rhetoric detector | Sonnet 5 | — | — | — | — |

- **Panel wall-clock (round 2) vs. 8s budget:** —
- **Projected cost per event hour (total):** —
- **Total spend of the measurement run:** —
- **Date run:** —
