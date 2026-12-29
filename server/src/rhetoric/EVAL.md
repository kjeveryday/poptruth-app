# Rhetoric track — eval set

prds/rhetoric-track.md §8 ("Fixtures required") and CLAUDE.md's closing line on the
PRD index: *"Rhetoric is last of the tracks to build but its eval set should be
started first — the hand-labelled corpus is the long pole in the whole project."*

This document is the scaffolding for that corpus, and a blunt statement of what it
is not.

---

## 0. The one thing to not miss

**`server/fixtures/rhetoric/eval-set.json` and `negative-examples.json` are
synthetic. Every entry in both files carries `"label_source": "synthetic"`. No
precision number computed against them today is a real precision number — it is a
test that the arithmetic is correct, nothing more.** Treat any number derived from
these files exactly the way you'd treat a unit test passing on mock data: necessary,
not sufficient. See §5 for exactly what has to happen before that changes.

---

## 1. Why the eval set is the long pole

Everything else in this track — the detector prompt, the steelman prompt, the
receipts prompt, span verification, confidence tuning — is code or prompt text that
can be written and iterated on in an afternoon. None of it can be *validated*
without ground truth, and ground truth here is unusually expensive to produce:

- It requires **real recorded debate transcripts** (the PRD says "drawn from
  recorded debates," not synthesized ones — a synthetic corpus can only ever
  validate the arithmetic of the harness, not whether the detector generalizes to
  how people actually distort each other's positions in the wild).
- It requires **two people, independently**, per turn — not one annotator, because
  a single annotator's judgment of "is this a straw man" is exactly the kind of
  call this PRD is explicit is subjective and mind-reading-adjacent (§1: "we cannot
  know whether a speaker meant to distort... a finding says this characterisation
  does not match what was actually said"). Two independent reads, with disagreement
  as a first-class recorded field, is the minimum structure that makes "does not
  match" a checkable claim about the corpus rather than one person's opinion.
- It requires **at least 40 turns per technique** (§8), which at two annotators per
  turn, plus adjudication time on disagreements, is real person-hours before a
  single precision number can be trusted.
- Everything downstream is gated on it: §4.5 rule 16 says the confidence mappings
  (0.90 / 0.55 / 0.70) are "initial values" whose tuning against the eval set "is an
  acceptance criterion, not a follow-up" (acceptance 5). You cannot tune against a
  corpus that doesn't exist. The detector prompt itself can't be judged done until
  it's been run against real labelled turns (acceptance 1, 3, 4).

Hence: start it first, even though — especially because — it's the piece that can't
be faked with more engineering time.

---

## 2. The two-annotator protocol (as specced here; not yet run for real)

Every turn in `eval-set.json` and `negative-examples.json` has this shape:

```
{
  "id": "...",
  "technique" | "resembles_technique": "straw_man" | "whataboutism",
  "quoted_turn": { "event_id", "text", "media_ts" },
  "referent_turn": { "event_id", "text", "media_ts" },
  "annotator_a": { "id", "label", "technique", "rationale_ack" },
  "annotator_b": { "id", "label", "technique", "rationale_ack" },
  "disagreement": boolean,
  "resolution": {
    "final_label", "final_technique", "method": "agreement" | "adjudicated",
    "resolved_by", "notes"
  },
  "label_source": "synthetic" | "human"
}
```

The protocol this shape encodes, for when real labelling starts:

1. **Two annotators label independently**, each seeing the full transcript context
   around `quoted_turn` and `referent_turn` — never seeing the other annotator's
   label, and never seeing what the detector (once built) predicted. Blind, not
   sequential.
2. Each records a `label` (the technique name, or `"none"`) and enough of a
   rationale to be checkable later — the `rationale_ack` field in the synthetic data
   is a placeholder for what should be real free-text reasoning in the human
   version, not a checkbox.
3. **`disagreement` is set mechanically** — true whenever `annotator_a.label !==
   annotator_b.label`. It is never hand-waved away; every `true` gets a
   `resolution`.
4. **Resolution.** Two-annotator disagreement is resolved by a third read — a lead
   annotator or a discussion between the original two — that either confirms one
   annotator's read or overturns both. `resolution.method` records which:
   `"agreement"` when the two annotators already matched (`resolved_by: null`), or
   `"adjudicated"` when a third read was needed. `resolution.final_label` is the
   only label anything downstream (precision computation, confidence tuning) is
   allowed to read. The per-annotator labels are kept for auditing the process
   itself — e.g. discovering one annotator systematically over-flags a technique —
   never averaged or voted into the ground truth informally.
5. **Every entry is stamped `label_source`.** `"synthetic"` for anything not backed
   by a real annotator (currently: everything). `"human"` once real annotators
   produce it. Nothing downstream is allowed to treat a `synthetic` entry as ground
   truth for an air/no-air decision — see §4.

`eval-set.json`'s synthetic corpus deliberately includes disagreement cases (10 of
the 80 turns) and `negative-examples.json` deliberately includes cases where one
simulated annotator was initially fooled (4 of 10) — not because that's realistic
data, but because the *shape* needs to have been exercised by something before real
annotators hit it. A schema that's never had a disagreement recorded against it is a
schema that hasn't been tested.

---

## 3. What's in the files right now

| File | Count | Breakdown |
|---|---|---|
| `fixtures/rhetoric/eval-set.json` | 80 turns | 40 `straw_man`, 40 `whataboutism` — meets the §8 "at least 40 per technique" floor, on synthetic data |
| `fixtures/rhetoric/negative-examples.json` | 10 turns | 6 resembling `straw_man`, 4 resembling `whataboutism` |
| `fixtures/rhetoric/fast-accurate-speaker.json` | 12 verdict samples | gish gallop meter fixture — real arithmetic fixture, not a labelling problem (see §6) |

**100% of `eval-set.json` and `negative-examples.json` is `label_source:
"synthetic"`.** 0% is human-labelled. A harness that reports this fraction (rather
than silently treating every row as ground truth) is the whole point of the
`label_source` field — see §4.

The synthetic turns are built from ten straw-man "families" and ten whataboutism
"families" (a nuanced referent statement / distorted characterization pair, or a
direct question / deflecting-answer pair), each instantiated four times across four
synthetic debates with different speaker names and `media_ts` offsets. They are
plausible, not real: no synthetic turn should be cited as evidence a detector
works on actual political speech. Their only job is to make sure the *file shape*
and the *precision computation* are exercised correctly before a single real
annotator opens a transcript.

The negative examples are built the same way, but each pairs a genuine referent
statement with a characterization that uses different (sometimes blunter or more
general) words, or a directly relevant comparison, without changing scope — every
entry carries `why_it_looks_like_the_technique` and `why_it_is_fair` explaining the
trap. That's the intent behind "genuinely hard" negatives: a negative that's
obviously not the technique measures nothing, because nothing would ever flag it.

---

## 4. Precision per technique, not in aggregate (acceptance 4)

**"Precision per technique" means:** for each of `straw_man` and `whataboutism`
separately, `true_positives / (true_positives + false_positives)`, computed only
over turns whose `resolution.final_label`/`final_technique` is the technique in
question (positives from `eval-set.json`) or which resemble it
(`negative-examples.json`), against whatever the detector predicted for that turn.
Two numbers, never blended into one.

**Why aggregate precision would hide the failure that matters:** this track's own
risk framing (§1) is that a wrong straw man finding is a broadcast accusation about
how someone argues, while a wrong whataboutism finding is the same but for a
different, arguably less inflammatory pattern. Suppose a detector runs at 95%
precision on whataboutism and 40% on straw man. Aggregated over, say, equal-sized
positive sets, that reads as a comfortable ~68% overall — a number nobody would
block a launch over. But 40% precision on straw man means *more than half of aired
straw-man accusations are wrong*, which is exactly the catastrophic failure mode
§4.4 is built around structurally preventing at the span-verification layer. An
aggregate number launders that risk into an average that looks fine. Acceptance 4
exists specifically so this can't happen by accident.

**What's implemented today:** `gish-gallop.test.ts` contains a small,
self-contained reference implementation of this computation — `labelSourceBreakdown()`
and `precisionPerTechnique()` — exercised against `eval-set.json` and
`negative-examples.json` with a synthetic, hand-constructed set of "predictions" (a
mix of correct and deliberately wrong labels) standing in for a detector run. Those
tests prove three things: (a) the per-technique split actually produces two
different numbers rather than collapsing to one, (b) an aggregate computed from the
same inputs would report a different, more flattering number than either
per-technique figure — demonstrating the masking effect above on this project's own
data shape — and (c) `labelSourceBreakdown()` correctly reports 100% synthetic / 0%
human on the current files rather than silently passing them off as validated. It
does **not** run any real detector — there is no detector in this file's scope
(that's `trigger.ts`/`spans.ts`/`lenses.ts`, owned elsewhere). Once that detector
exists, its predictions feed the same `precisionPerTechnique()` shape against the
same fixtures, and the number becomes meaningful exactly to the extent the
underlying labels are `human` rather than `synthetic`.

---

## 5. Acceptance 12: per-speaker skew

> "Per-speaker finding counts are logged and reviewed for skew. A detector firing
> several times more often on one participant is either a real asymmetry or a lean
> in the prompt — and we need to know which before it airs."

This file's scope does not implement the logging or the review — that lives with
whatever assembles findings across a session (detector/spans/lenses, and
downstream, the session record and producer console). What belongs here is the
standard the review has to meet, since the eval set is the only place that standard
can be checked against a controlled sample:

- **What "logged" means:** every emitted rhetoric finding (straw man, whataboutism,
  or gish gallop) carries `speaker_roster_id`. A session-level count, grouped by
  that field, must exist somewhere queryable — it does not need to be a new
  artifact, but it cannot be something a human has to reconstruct from raw events
  after the fact.
- **What "reviewed for skew" means, concretely:** before a session's findings are
  trusted, someone looks at the per-speaker count and asks whether the skew is
  explained by an independent variable — most obviously, speaking time or turn
  count. A speaker who talked for 70% of the session having 70% of the findings is
  not evidence of anything. A speaker who talked for 30% of the session and
  accumulated 80% of the findings is a signal to check the prompt for a lean before
  trusting the numbers, not a signal to publish a claim about that speaker's
  rhetoric.
- **Why the eval set matters here specifically:** the synthetic corpus in
  `eval-set.json` was built with a **deliberately balanced** speaker/target
  assignment across four synthetic debates (`speakerPairs` alternates who plays
  which role by variant index) specifically so that, once a real detector exists,
  running it against this file's turns (or a labelled variant with balanced
  speakers) is one way to check whether skew shows up even when the input is
  constructed to be even. Skew appearing on a deliberately balanced input set is a
  much stronger signal of a prompt lean than skew appearing on live debate data,
  where the participants may simply not have argued the same way. This file does
  not compute or assert anything about skew today (there is no detector to run) —
  it is built to make that check possible later without re-deriving a balanced
  fixture from scratch.

---

## 6. Gish gallop is a different kind of fixture

`fast-accurate-speaker.json` is not part of the two-annotator corpus and shouldn't
be read as if it needs human labelling — §4.6 rule 17 is explicit that the gish
gallop meter makes **no model call**, so there is no detection judgment to disagree
about. It is a fixture of `{speaker_roster_id, media_ts, unsupported}` samples (the
`GishSample` shape from `types.ts`) constructed so that `claims_per_minute` clears
the 3.0 threshold while `unsupported_ratio` stays well under 0.5 — the one input
shape that must never fire (acceptance 6, rule 20). `gish-gallop.test.ts` feeds it
through `RollingGishGallopMeter` directly and asserts on the arithmetic; there is no
precision number to compute here because there is no prediction, just a
deterministic rolling-window calculation.

---

## 7. What has to happen before any number here is trustworthy

In order, roughly:

1. **Get real recorded-debate transcripts** — the PRD's own words: "drawn from
   recorded debates." Synthetic text cannot stand in for this; the whole risk this
   track manages is about how people actually distort each other's arguments,
   which is not something a template can approximate well enough to validate a
   detector against.
2. **Recruit and brief two independent annotators** (plus a third for
   adjudication) on the technique definitions in §2 of the PRD, especially the
   explicit non-goal in §1: label *pattern*, never *intent*. This is a real
   training/calibration step, not a formality — the whole reason two annotators
   are required is that this judgment is contestable.
3. **Label at least 40 turns per technique, independently, blind to each other**,
   replacing the synthetic `eval-set.json` turns (or extending past 80 if the real
   corpus needs more to reach a trustworthy sample after removing turns that turn
   out to be ambiguous or unusable).
4. **Label a hard negative set** the same way — real debate turns that superficially
   resemble a technique but are fair, not templated ones. This is probably the
   hardest sourcing step, since "a fair characterization that sounds like a straw
   man" doesn't announce itself in a transcript; it likely requires deliberately
   searching for cases where one candidate paraphrases another accurately but
   unflatteringly.
5. **Resolve every disagreement** the way §2 specifies, and record the resolution —
   not just the final label, so the corpus stays auditable.
6. **Flip `label_source` to `"human"`** on every entry that's gone through the
   above, and — critically — never on any entry that hasn't. A mixed corpus is fine
   as an interim state as long as `labelSourceBreakdown()` keeps reporting the true
   split; what's not fine is letting the synthetic fraction quietly go to zero in
   the reported number while the underlying data hasn't changed.
7. **Run the actual detector/steelman/receipts pipeline** (once built) against the
   now-human-labelled corpus, and compute `precisionPerTechnique()` for real.
8. **Only then** treat §4.5's confidence mappings as tuned (acceptance 5), treat
   the steelman lens's refutation rate as validated (acceptance 3), and treat the
   0.85 air threshold as calibrated rather than assumed.

Until step 6 is done for a meaningful fraction of the corpus, every "precision" this
project can report is a statement about test code, not about the detector.
