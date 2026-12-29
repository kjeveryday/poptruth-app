# Confidence gate threshold tuning

Status: **not done.** This document exists to satisfy PRD acceptance criterion 8
by describing the procedure and shipping the harness it needs. The only data so far is
two runs of one real debate (§5): enough to show a rule was wrong, not enough to tune
anything. Do not read the presence of this file as "tuning complete."

## 1. The thresholds are unvalidated initial values

`INITIAL_GATE_THRESHOLDS` in `server/src/feed/types.ts` —

```ts
export const INITIAL_GATE_THRESHOLDS: GateThresholds = { word: 0.6, utterance: 0.7 };
```

— is exactly what its name says: an initial value picked without data, carried
over from `service-worker-ex.js` per `CLAUDE.md`'s "Constants carried over from
the extension" table. `prds/live-event-feed.md` §4.6 is explicit that this is
not sufficient on its own:

> Both thresholds are initial values chosen without data. They must be tuned
> against the fixture set before first broadcast; acceptance requires a
> measured false-suppression rate, not merely that the gate fires.

Acceptance criterion 8 restates it even more bluntly: shipping 0.6 / 0.7
untested does not satisfy the criterion. Every function in `gate.ts` takes
`GateThresholds` as an explicit, injectable parameter — `INITIAL_GATE_THRESHOLDS`
is used only as the constructor default in `createConfidenceGate()`, nowhere
else — specifically so this tuning work can be done later without touching gate
logic.

## 2. What "false-suppression rate" means here

Two distinct error rates matter, and they trade off against each other as the
thresholds move:

- **False-suppression rate** — the gate marks `suppressed: true` on an
  utterance whose transcription was actually fine. Cost: a real, checkable
  claim never reaches the analysis tracks. The audience sees a "transcription
  uncertain" marker on a claim that didn't deserve one.
- **Missed-suppression rate** — the gate marks `suppressed: false` on an
  utterance whose transcription was actually wrong (a misheard number, a
  misheard name). Cost: exactly the failure mode CLAUDE.md calls out — "a
  misheard figure producing a confident FALSE about a named person is the
  worst failure mode this system has."

These costs are not symmetric, but that's a product judgment to make *from* the
measured rates, not a reason to skip measuring one of them. Report both.

## 3. What data is needed

A **labelled fixture set**: utterances where

1. The ASR's actual output is known — `text`, `words[]` with their real
   per-word confidences, exactly as `AsrUtterance` in `server/src/feed/types.ts`
   shapes it. This is what the gate consumes; no live ASR call is needed to
   tune it.
2. **Ground truth is known independently of the ASR** — i.e. someone listened
   to the source audio (or has the original script) and can say, for each
   utterance, whether the transcription was accurate enough to act on. Without
   an independent ground truth, "suppression was correct" is unanswerable —
   you'd be scoring the gate against its own input.

Concretely, build `LabeledGateFixture[]` (exported from `gate.ts`):

```ts
export interface LabeledGateFixture {
  id: string;
  utterance: AsrUtterance;
  /** Human-verified: was this utterance's transcription actually bad enough
   *  that suppression was the right call? */
  shouldSuppress: boolean;
}
```

Sources for this set, in order of how directly they answer the question:

- The **synthetic low-confidence clip** required by PRD §8 fixtures ("audio
  with a deliberately unclear number") — a garbled utterance is guaranteed
  to have known ground truth (`shouldSuppress: true`) because you deliberately
  broke it, and you know what the clean number was.
- A sample of utterances from the **two recorded debate fixtures** required by
  PRD §8 — most of these should be clean (`shouldSuppress: false`); a working
  gate should mostly leave them alone at any reasonable threshold, which is
  exactly why they're useful for measuring false-suppression rate.
- Deliberately constructed edge cases: a real name spoken clearly but with one
  low-confidence word nearby that ISN'T the name (should not suppress); a
  number spoken clearly but rendered with an ASR quirk (should not suppress);
  a genuinely garbled name (should suppress).

Aim for at least a few dozen fixtures per side (suppress / don't-suppress) —
enough that a single fixture flipping doesn't swing the rate by more than a
percentage point or two. Store them as JSON under `server/fixtures/asr/` (the
`garbled-number.json` fixture referenced by `gate.test.ts` is the first one of
these; it demonstrates the shape but is a single fixture, not a tuning set).

## 4. The sweep harness

`sweepGateThresholds` in `gate.ts` is the mechanical half of this procedure —
it does not pick thresholds, it reports the two error rates for every
threshold pair so a human can choose the tradeoff:

```ts
export function sweepGateThresholds(
  fixtures: readonly LabeledGateFixture[],
  wordThresholds: readonly number[],
  utteranceThresholds: readonly number[],
): ThresholdSweepResult[];
```

`ThresholdSweepResult` reports, per `(word, utterance)` pair: `total`,
`falseSuppressions`, `missedSuppressions`, and the two rates as fractions.

### Procedure

1. Build the labelled fixture set described in §3, as `LabeledGateFixture[]`.
2. Choose a grid to sweep, e.g. `wordThresholds = [0.3, 0.4, 0.5, 0.6, 0.7]`,
   `utteranceThresholds = [0.5, 0.6, 0.7, 0.8]`.
3. Call `sweepGateThresholds(fixtures, wordThresholds, utteranceThresholds)`.
4. Inspect the grid. Discard any pair whose `missedSuppressionRate` is above
   whatever ceiling the team sets for "a wrong name/number aired" risk — per
   CLAUDE.md this should be a very low ceiling, since this is the stated worst
   failure mode.
5. Among the pairs that pass step 4, pick the one with the lowest
   `falseSuppressionRate`. That's the tuned `GateThresholds`.
6. Replace the value passed to `createConfidenceGate()` at the call site with
   the tuned thresholds (do NOT change `INITIAL_GATE_THRESHOLDS` itself — that
   constant documents the untuned starting point and other components may cite
   it as such).
7. Record the chosen thresholds and the measured rates that justified them in
   this file, replacing this section with the actual result.
8. Re-run the sweep whenever the fixture set grows meaningfully, or whenever
   the ASR provider changes (a provider swap can shift the whole confidence
   distribution, silently invalidating a threshold tuned against the old one).

### Example (illustrative only — not a real measurement)

```ts
import { sweepGateThresholds } from './gate.ts';
import { fixtures } from './__fixtures__/labelled-set.ts'; // does not exist yet

const grid = sweepGateThresholds(
  fixtures,
  [0.3, 0.4, 0.5, 0.6, 0.7],
  [0.5, 0.6, 0.7, 0.8],
);

for (const r of grid) {
  console.log(
    `word=${r.thresholds.word} utt=${r.thresholds.utterance} ` +
      `false=${(r.falseSuppressionRate * 100).toFixed(1)}% ` +
      `missed=${(r.missedSuppressionRate * 100).toFixed(1)}%`,
  );
}
```

## 5. First real data: two runs of one debate (and the policy change it forced)

Two runs of the same five minutes of a real televised two-candidate debate through real
Deepgram (Nova-3), 76 and 77 final utterances. **This is not the §3 fixture set**: it has
no audio-verified labels and no garbled positives, so it measures false suppression only.
It is the first evidence there is, and it is enough to show one rule was wrong.

### What the legacy rules did

| Rule | Run 1 (76) | Run 2 (77) |
|---|---|---|
| mean word confidence < 0.7 | 0 | 0 |
| numeral in a low span | 0 | 0 |
| proper noun in a low span | **8** | **8** |
| utterances suppressed | **8 (10.5%)** | **8 (10.4%)** |
| …suppressed by the proper-noun rule *alone* | 8 | 8 |

Every suppression had a mean confidence of 0.88-0.95. What they removed: a checkable claim
(a candidate's "most effective lawmaker" credential, where the only doubtful word was the
party adjective "Democratic", at 0.51), the other candidate's self-introduction, and the
moderator's introductions of both candidates. A suppressed utterance is invisible to every analysis
track, so the proper-noun rule cost the transcript, not a warning label.

The proper-noun detector over-detects on purpose, and here it flagged: a party adjective
("Democratic" ×3 in the doubtful spans), a studio name, a streaming brand, and the
candidates' own surnames and first names in four different spellings.

### What changed

An utterance is suppressed only when it is unreliable *as a whole*:

1. mean word confidence < `utterance` (0.7, unchanged), or
2. a share of at least `lowShare` (**0.35**) of its words — and at least 3 of them
   (`MIN_LOW_WORDS_FOR_SHARE`) — sit in low-confidence spans, or
3. a numeral sits in a low span (unchanged; see below).

A low-confidence proper noun no longer suppresses. Each low span instead carries a `kind`:
`numeral`, `proper_noun`, or `expected_name` (a roster member or supplied keyterm in a
doubtful spelling — the ASR struggling with a name it was told about, matched fuzzily so
"Al Nur" / "Al Nur" count for "Al-Noor"). Party and nationality words ("Democratic")
get no kind at all. `feed/confidence/doubt.ts` is the question a consumer asks of that
label: does this claim rest on a `numeral` or `proper_noun` span?

### Measured on the two logs (`feed/replay-log.ts`)

| | Legacy | Current |
|---|---|---|
| Run 1 suppressed | 8 / 76 | **0 / 76** |
| Run 2 suppressed | 8 / 77 | **0 / 77** |
| by rule (both runs) | proper noun 8 | mean 0, share 0, numeral 0 |
| doubtful spans now carried | n/a | per run: 3 `proper_noun`, 4 `expected_name`, 0 `numeral` |

Highest share of words in low spans on any utterance: 0.167 (a 12-word line with 2).
Lowest mean confidence: 0.884; 5th percentile 0.91; median 0.977. Sweep over both logs
(153 utterances, every one labelled "should not suppress" from reading the text):

- `word` ∈ {0.5, 0.6, 0.7} × `lowShare` ∈ {0.2, 0.35, 0.5}: **0 false suppressions** at any
  `utterance` ≤ 0.8. At `utterance` = 0.9, 6 of 153 (3.9%) are falsely suppressed — so the
  mean threshold has real headroom on this audio but not unlimited.
- `lowShare` did not matter anywhere on this data (max observed 0.167); 0.35 is chosen to
  be well above it and well below "most of the line", not tuned.

### What this does not establish

- **Every number above is an initial value.** 0.35 and the 3-word minimum were chosen from
  one 5-minute sample of one broadcast with clean studio audio. They say the new rule does
  not eat clean speech; they say **nothing** about whether it catches bad speech. There are
  no positives in this data, so the missed-suppression rate is unmeasured — still the
  acceptance-criterion-8 work in §3-§4. Re-run `replay-log.ts` and `sweepGateThresholds`
  on any new log, and on crosstalk, music beds, phone-in audio.
- **The log has no per-word confidences.** `replay-log.ts` reconstructs words: those inside
  a logged span take the span's confidence, the rest take the value that reproduces the
  logged mean. Exact for the mean and span rules; the share rule is exact only to the
  ASR's tokenisation.
- **The numeral rule is unchanged and unexercised** (0 hits in 153 utterances). It stays a
  whole-utterance suppression because a figure cannot be "checked carefully" — a wrong
  number is the worst error on air, and until the verdict track consults `kind` there is
  nothing downstream to catch it. Revisit once `claimRestsOnDoubt` is wired.
- **Until the verdict track consults `kind`, a claim resting on a doubtful *name* is
  checked as if it were certain.** That is the cost of this change and the reason
  `doubt.ts` exists. See the report that introduced it for the exact one-line change.

## 6. Status

The §3 labelled fixture set still does not exist. The 0.6 / 0.7 word and utterance
thresholds are unchanged initial values; they were not found wrong by the two real logs
(no clean utterance was suppressed by them), but nothing has tested them against bad
audio. `lowShare` = 0.35 is a new initial value. Do not cite this file as evidence any of
the three have been validated.
