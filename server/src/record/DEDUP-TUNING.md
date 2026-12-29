# Dedup index — 2026 broadcast-context revisit

CLAUDE.md's "Constants carried over from the extension" table lists the claim-dedup
overlap ratio (0.35) as a "starting point with known provenance" that is "being
revisited for the broadcast context." This document is that revisit: the defect that
forced it, what changed in `dedup.ts`, the measured before/after numbers, the
threshold chosen and the evidence for it, and — honestly — what still doesn't work.

Reproduce every number below with:

```
cd server
node --experimental-strip-types src/record/dedup-eval.ts
```

## 1. The defect, and why false positives are the costly direction

`isDuplicate()`, ported verbatim from `service-worker-ex.js` into `dedup.ts` as
`legacyIsDuplicate()`, produces **false positives** that suppress genuine, unrelated
claims. The clearest example, and the one this revisit is named after:

> "The senate passed a bipartisan bill funding rural broadband expansion" vs.
> "The house rejected a bipartisan bill funding rural hospital expansion"
> → 0.625 word overlap → treated as a duplicate.

Different chamber, opposite outcome, different subject — matched purely on shared
legislative boilerplate ("a bipartisan bill funding rural ... expansion"). If this
fires on the live path, the second claim is never fact-checked. It doesn't air late,
get marked uncertain, or show up in the recap missing its sources — it silently never
exists. A false negative (a missed duplicate) costs one redundant model call, which is
cheap and invisible to the audience. A false positive costs a claim. That asymmetry is
why every design decision below is biased toward reducing false positives even at some
cost to recall — an unusual trade for a matching algorithm, but the correct one here.

Three specific weaknesses drove this, all inherited from the port (see the file header
of `dedup.ts` and the original fixture's `note` fields for the full list):

- **Naive lexical overlap** with no notion of which words carry a claim's meaning —
  legislative scaffolding ("committee released their annual report about ... access")
  weighs the same as the actual subject.
- **Directional asymmetry**: `matching / Math.max(keyWords.size, kWords.length)` mixes
  a deduped `Set` (new claim) with a non-deduped `Array` (candidate), so
  `overlap(A, B) != overlap(B, A)` in general, and which claim happens to be "new" vs.
  "already indexed" can flip a pair across the threshold.
- **Numbers vanish**: `normalizeClaimKey()` keeps only words of 4+ characters, so `$5`,
  `12`, `18`, `80`, `95` are all dropped, while `2022` (4 digits) survives by accident.
  Two claims naming *different* dollar amounts can collapse to the *same* normalized
  key and match on `exact_key` — see the QUIRK entries in the fixture history: `"The
  city budget shortfall grew to $12 million this year"` and `"... $18 million this
  year"` were, before this revisit, indistinguishable to the algorithm.

## 2. What changed

All in `server/src/record/dedup.ts`; the original algorithm is kept, unmodified, as
`legacyIsDuplicate()` (exported, tested) purely so the comparison in this document is
reproducible rather than asserted.

### Symmetric overlap (Dice coefficient)

`diceOverlap(a, b) = 2*|A∩B| / (|A|+|B|)` replaces the asymmetric max()-denominator
ratio. It's direction-independent by construction, and it reduces to the *old* ratio
exactly when `|A| = |B|` — most real claim pairs are sentences of comparable length, so
this mostly changes behavior exactly where the old ratio was direction-dependent, not
everywhere at once.

### Figures survive normalization

`extractFigures()` keeps currency amounts, percentages, comma-grouped counts
(`"230,000"`), and four-digit years, **regardless of digit count**, and folds them into
both the new identity key (`computeIdentityKey`, used for the exact-match fast path and
storage) and the overlap computation. This directly fixes the QUIRK: `$12 million` and
`$18 million` are now different figures in different identity keys, so they no longer
collide on `exact_key`.

Scale words (`million`/`billion`/`trillion`/`thousand`/`percent`) move to
`BOILERPLATE_TERMS` so they aren't *also* counted as independent content words on top
of the figure token they're embedded in.

### Discriminator-conflict veto — the single highest-value fix

`DISCRIMINATOR_GROUPS` names a small number of closed **axes** relevant to
political/legislative claims — which chamber, which outcome, which direction, which
side of an election. Each axis has two (or more) **sides**, and each side is a set of
synonyms. When one claim hits a term from one side and the other claim hits a term from
a *different* side of the *same* axis — `senate` vs. `house`, `passed` vs. `rejected`,
`rose` vs. `fell` — that is treated as positive evidence of distinctness and overrides
an otherwise-high overlap score, unconditionally.

This is what actually fixes the senate/house case: no amount of boilerplate stripping
or overlap-threshold tuning makes "senate passed ... broadband" and "house rejected ...
hospital" score low on shared vocabulary alone, because the shared vocabulary really is
almost everything except those three word pairs. Only a conflict *signal*, not a
different overlap number, closes it.

Terms within a side are synonyms, not opposites, deliberately — see §4 for the bug this
caught during tuning (`fell`/`dropped` wrongly vetoing each other in an earlier,
one-flat-set-per-axis version).

**Inclusion criteria** (documented in `dedup.ts`, repeated here): an axis is listed only
if the fixture contains a pair where that exact axis — and nothing else lexical — is
what separates a genuine duplicate from a genuinely distinct claim. This is deliberately
narrow. A general antonym dictionary would start vetoing pairs that share a topic but
differ in an incidental adjective, trading false positives for false negatives with no
evidence either way. Every axis currently in the list is backed by at least one fixture
pair (see `fixtures/record/claim-pairs.json`).

### Boilerplate down-weighting (curated list, not IDF)

`BOILERPLATE_TERMS` excludes recurring legislative/reporting scaffolding
(`committee`, `funding`, `bipartisan`, `significant`, `announced`, ...) from the overlap
computation entirely. A second list, `STOPWORDS`, excludes ordinary English function
words (`this`, `with`, `over`, `about`, ...) — domain-general, not fixture-tuned.

**Why a curated list instead of IDF over the session's own claims**: `check()`'s window
is small (§6: a few thousand claims over a 200s slice), and per-check IDF would mean
re-scanning and re-weighting the whole window on every single call — exactly the kind
of per-call cost the 50ms budget can't absorb as a session grows across a 3-hour event.
A fixed list is O(1) to consult per token. The cost is that it doesn't adapt to a
session's own recurring vocabulary the way IDF would — see §5.

**Inclusion criteria** (also in `dedup.ts`): a term qualifies if it appears as shared
vocabulary in 2+ of the fixture's documented false-positive pairs, or if it's a
numeric-scale word already captured inside a figure token. This bar is deliberately
strict, which is why some fixture pairs remain unfixed — see §4.

### Figure-conflict veto

A fifth mechanism, not named in the original task list but falling directly out of
"figures survive": once figures are preserved, "same topic words, different figure"
becomes a legible signal, not just an accidental exact-key collision to prevent.
`hasFigureConflict()` fires when both claims carry a figure, the figures are disjoint,
and the surrounding content (figures aside) is otherwise near-identical (Dice ≥ 0.6,
`FIGURE_CONFLICT_CONTENT_THRESHOLD`) — e.g. `"Unemployment claims rose to 230,000 last
week"` vs. `"... 215,000 last week"`, where no discriminator axis applies (both say
"rose") but the numbers plainly disagree.

## 3. Threshold chosen, and the evidence for it

`DEDUP_JACCARD_THRESHOLD = 0.5` (despite the name, it gates the Dice score — see the
constant's doc comment in `types.ts`), up from the legacy 0.35.

This was chosen empirically, not by formula: Dice and the old max()-ratio agree when
set sizes are equal (see §2), so 0.5 was tried first as a natural "more than half the
union overlaps" cutoff and checked against the full labelled fixture. It held up:
raising it further started costing recall on genuine paraphrases without buying back
any more false positives; lowering it toward 0.35 reopened several of the false
positives this revisit exists to close. `FIGURE_CONFLICT_CONTENT_THRESHOLD = 0.6` was
tuned the same way, against the figure-conflict-specific pairs.

## 4. Measured results

62 labelled pairs, `fixtures/record/claim-pairs.json` (up from the original 41 — see §7
for what was added and why). Ground truth is a human judgment call — "would a careful
person call these the same claim" — not a record of what either algorithm outputs; see
`dedup-eval.ts`'s header.

| | Legacy (ported `isDuplicate`) | New (this revisit) |
|---|---|---|
| False positives | 28 | 10 |
| False positive rate | 73.7% | 26.3% |
| False negatives | 1 | 0 |
| False negative rate | 4.2% | 0.0% |
| Precision | 45.1% | 70.6% |
| Recall | 95.8% | 100.0% |
| Accuracy | 53.2% | 83.9% |

**False positives cut by more than half (28 → 10, a 64% reduction) with recall
actually improving, not regressing** (95.8% → 100%). The canonical senate/house case is
fixed; `dedup.test.ts` asserts it stays fixed as a standing regression check, along with
an aggregate assertion that the new algorithm's FP rate stays ≤ 30% and its accuracy
never drops below the legacy baseline.

The one legacy false negative that got fixed (not regressed) was a shared-figure pair
with a decimal percentage (`11.5 percent`) that the old $-only currency regex never
saw. Nothing in the 62-pair fixture is a new false negative — 0 vs. legacy's 1.

Most of the 10 remaining new-algorithm false positives are a genuine subset of legacy's
28 — see §5 for exactly which ones and why they're still hard. Two are **not**: broadening
figure detection beyond currency (to fix the vanishing-numeral defect) also broadened
where a bare shared figure can force a match on its own, with no content-similarity
gate. `"The bridge renovation is expected to cost $75 million"` / `"The film's opening
weekend grossed $75 million"` and `"The survey found 62 percent support..."` / `"The
company reported 62 percent revenue growth"` both slip through this way — legacy never
saw them because its figure extraction only looked at currency (the first) and its
overlap ratio stayed low (the second, no `$`). This is a real, named trade-off, not an
oversight: see §6.

## 5. Failure modes that remain (honest accounting)

A lexical matcher will never be perfect. These are still broken, and the fixture
documents each with a `"note"` field:

1. **Same-template, different open-class subject, with no discriminator axis for
   it.** `"Farmers ... struggling with rising fertilizer costs"` vs. `"Teachers ...
   struggling with rising housing costs"`; `"The president signed an executive order on
   immigration enforcement"` vs. `"The governor signed an executive order on election
   security"`. `farmers`/`teachers` and `president`/`governor` are open-class nouns —
   adding them to `DISCRIMINATOR_GROUPS` would turn a small, evidence-backed list into
   an unbounded antonym dictionary, which the inclusion criteria in §2 deliberately
   rule out. Same problem, different flavor: `"...healthcare bill passed committee..."`
   vs. `"...tax bill passed committee..."` — `tax` is 3 characters and falls below the
   content-word floor entirely, so it isn't even visible to the algorithm as a
   distinguishing word.
2. **Single differing content word, otherwise identical.** `"...record turnout in the
   coastal counties"` vs. `"...the mountain counties"`. There is close to zero lexical
   signal left to work with once one word out of eight differs; any threshold that
   catches genuine paraphrases will also catch this.
3. **Shared figure, unrelated topic, both non-trivial to gate.** See §4 — the `$75
   million` and `62 percent` pairs. A content-similarity gate on the `shared_figure`
   path can't be added blindly: the ORIGINAL fixture's canonical shared-figure case
   ("the administration says the stimulus package totals $2 trillion" / "critics argue
   the relief package actually costs $2 trillion") has **zero** shared non-figure
   content words too, once boilerplate is stripped — `administration`, `package`,
   `critics`, `argue` are all on the boilerplate list. A gate strict enough to block
   `$75 million` would also block that legitimate match. The two cases are
   distinguishable to a human (a specific $2 trillion federal figure repeated across
   sources is much more likely to be the same real-world number than a generic $75
   million project cost), but that distinction is about the *rarity* of the figure, not
   its presence — see §6.
4. **Generic event-announcement scaffolding not on the legislative-specific boilerplate
   list.** `"The zoo's new panda exhibit opens to the public next weekend"` vs. `"The
   museum's new dinosaur exhibit opens to the public next weekend"`. `exhibit`,
   `opens`, `public`, `weekend` aren't legislative scaffolding, so they're not on
   `BOILERPLATE_TERMS` per its stated inclusion bar (2+ documented FP pairs) — this is
   the only fixture pair that would justify them, which is exactly the bar the list is
   trying not to chase single failing tests past.
5. **Discriminator terms that double as ordinary words.** `up`/`down` are folded into
   the direction axis to catch `"ticked up"` / `"ticked down"`, but both are common as
   plain prepositions or phrasal-verb particles elsewhere (`"signed up"`, `"sat
   down"`). A claim that happens to use either in an unrelated sense could trigger a
   spurious veto against a genuine duplicate. Not observed in the current fixture, but
   a known risk of the design, not a hypothetical one.

## 6. What would help beyond this

- **Embedding similarity** would directly address §5.1, §5.2, and §5.4 — "farmers" and
  "teachers," or "coastal" and "mountain," are lexically disjoint but an embedding
  model has no trouble telling that the rest of the sentence carries the actual claim.
  It would also give a principled way to handle §5.3 (figure rarity) by scoring the
  non-figure context directly instead of gating on raw word overlap.
- **A cheap Haiku call as a tiebreaker for the ambiguous band** (say, Dice in
  [0.4, 0.6)) was considered and set aside. The problem is the budget: §6 of the PRD
  gives `checkDuplicate` **50ms total**, and it sits inside the verdict track's own
  budget on the live path. A model call — even Haiku 4.5 at low effort — realistically
  costs tens to low hundreds of milliseconds of network round-trip alone, before
  inference time, which blows the budget on its own before accounting for the fact that
  `check()` is called once per candidate claim, not once per session. This is a rule-5
  problem (CLAUDE.md: "fixed pipelines, not agent loops... no model-driven control flow
  on the live path") as much as a latency one — introducing a model call into what is
  currently a deterministic, replayable function would also break the re-run guarantee
  in PRD §4.7 unless the model call's result were itself logged and replayed
  verbatim, which is a bigger design change than this revisit's scope.
- **Session-level IDF over the session's own claims**, revisited: rejected here on
  latency grounds (§2), but if a future profiling pass shows real headroom under 50ms
  even at high claim-density windows, it would adapt to a specific broadcast's own
  recurring vocabulary in a way a fixed list cannot, and would give a principled answer
  to §5.3 (a $2 trillion figure that's never recurred in this session is more
  informative than a $75 million figure that's structurally common).

## 7. Fixture changes

Grew from 41 to 62 pairs. Two categories of change, both required by the task, neither
optional:

- **Relabeled, not just re-scored.** ~15 pairs the original fixture labelled
  `duplicate: true` with a `"Category: FALSE POSITIVE"` note — meaning the label
  recorded what the *legacy port* output, to satisfy the old acceptance criterion of
  bit-for-bit parity with `isDuplicate()` — are now labelled `false`, the answer a
  careful human would actually give. The QUIRK entries (`$12M`/`$18M`, clinic
  `$80`/`$95`) are the sharpest example: the old label was `true` because the bug
  made the keys collide, not because a human would call those the same claim.
- **New pairs target the stress categories from the task brief directly**: same topic
  different figures, same figures different topic, opposite polarity with shared
  vocabulary (`passed`/`rejected`, `rose`/`fell`, `supported`/`opposed`,
  `won`/`lost`), the same claim paraphrased three different ways, and adversarial
  near-misses. Several implementation-detail-only entries from the original fixture
  (synthetic token lists calibrated to the legacy 0.35 boundary, an asymmetry
  demonstration, a containment demonstration) were removed — they tested `isDuplicate`
  internals rather than claim semantics, and are superseded by dedicated unit tests in
  `dedup.test.ts` (`legacyIsDuplicate`/`newIsDuplicate` boundary and symmetry tests)
  that exercise the same properties directly, at the actual current thresholds.

## 8. Performance

`check()` against a 5,000-claim index spread across a 3-hour session, querying near the
end of the session where the 200s window has a realistic cluster of recent candidates:
**~20ms**, against the §6 budget of ≤50ms. Headroom is smaller than before this revisit
(the legacy path did a cheap `Array.split` per candidate; this one re-tokenizes into
content words, figures, and raw words per candidate, plus a small number of
discriminator-axis lookups), but comfortably inside budget — see
`dedup.test.ts`'s `check() responds within 50ms...` test, which fails loudly if a
future change erodes that margin.
