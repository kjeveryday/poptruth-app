# Record-context balance

`server/src/context/balance.ts` — implements context-track.md §4.6, §4.9 rules 30-31,
§5, and acceptance 6/7/10/12. This document is the honest account of what it does,
what it costs, and — most importantly — what it does **not** prevent.

---

## Why distributional bias is invisible to per-item review

A reviewer checking bubbles one at a time is answering a narrow, local question: *is
this fact true, sourced, and fairly worded?* Every `record_context` bubble the context
track produces can pass that test individually — correct headline, resolvable source,
no editorializing — and the aggregate can still be lopsided, because "true and fair"
says nothing about *how often* it happens to any one person. If the track airs nine
sourced, accurate facts about one debate participant's record and two about the other,
nobody looking at bubble #7 in isolation has any way to notice that pattern — the
information needed to see it (everyone else's bubbles, and who they were about) isn't
present in the item being reviewed. Bias of this kind lives in the *shape of the whole
session*, not in any single output, so a check that only ever looks at one output at a
time is structurally blind to it, no matter how careful the reviewer is. On a channel
whose entire premise is impartiality, that is precisely the failure mode most likely to
do real, unnoticed damage — which is why it gets a dedicated, measurable mechanism
instead of being left to "the writer should be careful."

---

## What the constraint does and does not prevent

**What it does:** bounds the *count* of aired `record_context` bubbles about any one
roster participant relative to the least-represented participant, to a difference of at
most **two** numbers, both of which must hold before a bubble airs:

1. `BALANCE_MAX_DIFFERENCE` (2), measured over a trailing `BALANCE_WINDOW_S`
   (15-minute) media-time window — the original rule-20 bound.
2. `BALANCE_SESSION_MAX_DIFFERENCE` (2), measured cumulatively over the whole
   session — added in this revision; see "Whole-session cap" below for why.

When airing a bubble would violate either one, it is suppressed — with its own recorded
reason (`window_at_cap` or `session_at_cap`, both surfaced as `balance_suppressed`
defects with wording that says which), never silently dropped into the same bucket as
"the source was too weak" or conflated with each other.

## Whole-session cap: the decision, the evidence, and the cost

Rule 20 as written — "the difference between any two participants must not exceed 2" —
bounds the *trailing window*, not the *whole session*. Because early entries roll out of
that window before later ones arrive, a session can end meaningfully skewed while
satisfying rule 20 at every instant it was checked. This was not a hypothetical: the
original version of this file's stress fixture
(`fixtures/context/balance-stress.json`) proved it directly — replaying 9 available
Rivera candidates and 2 available Okafor candidates through the window-only ledger
produced **Rivera 5 aired / Okafor 2 aired**, a trailing-window spread that never
exceeded 2 at any instant, but a **cumulative spread of 3** by the time the 21-minute
fixture ended. That column is preserved in the fixture today as `window_only_*` —
kept deliberately, not deleted, because it is the evidence for the decision below.

**The decision:** add a whole-session cumulative cap, `BALANCE_SESSION_MAX_DIFFERENCE`,
enforced alongside the existing rolling window — both must allow a bubble before it
airs. **Value chosen: 2 — the same number as `BALANCE_MAX_DIFFERENCE`.** This is not a
new number invented for the occasion; it is rule 20's own stated bound ("must not exceed
2") applied to the aggregate the rule's own rationale is actually worried about — "the
bias lives in the distribution... not in any single item" describes the *whole session's*
distribution, not a 15-minute slice of it. A looser number would have been a real,
separate policy decision requiring its own justification; reusing rule 20's number is the
smallest change that directly closes the gap the fixture demonstrated, with no new
constant to tune from nothing.

**What it does to the stress fixture:** replaying the same 11 candidates through the
combined (`window_plus_session`) ledger changes exactly one decision versus
`window_only`: **`fact_R9`** (Rivera's ninth candidate, arriving at media_ts 1320) is now
suppressed. Critically, it is suppressed **by the session bound, not the window bound** —
the trailing window has, by that point, rolled every one of Rivera's early entries out of
consideration and would allow it (`windowedRatio(1320)` shows only a 1-bubble gap at that
instant). But Rivera's whole-session cumulative total (4, about to become 5) is already
3 ahead of Okafor's cumulative total (2), which exceeds
`BALANCE_SESSION_MAX_DIFFERENCE`. Suppressing it brings the final numbers to **Rivera 4
aired / Okafor 2 aired, cumulative spread 2** — at, not below, the cap, and strictly
better than `window_only`'s spread of 3. `balance.test.ts`'s "session cap" and
"balance-stress fixture" describe blocks assert this exact outcome, including that the
outcome's `reason` for `fact_R9` is specifically `session_at_cap`, not `window_at_cap` —
that distinction is the whole point of part B of this revision (see below).

**What it would have done to a session where one participant genuinely has far more
public record:** nothing different. This is the honest, uncomfortable part of the
decision: the ledger has no way to distinguish "the selection layer is one-sidedly
picking damaging facts about one person" from "one person genuinely has a much longer,
well-documented public record and the other does not." Both look identical to
`check()` — a lot of aired record context about one roster id, not much about the
other. In the stress fixture itself, Rivera's 9 available candidates versus Okafor's 2
are presented as a realistic composite of exactly this situation (§8's fixture
requirement: "a debate where one participant has a far richer public record than the
other"), and the session cap suppresses `fact_R4`, `fact_R5`, `fact_R7`, `fact_R8`, and
now `fact_R9` regardless of whether that richer record is deserved. The constraint does
not, and structurally cannot, ask "is this suppression fair to the audience's
understanding of a real asymmetry" — it only ever asks "is the count within bound."

**The cost — late-event silence:** because cumulative counts never decay (only
`reattribute()` reduces one), a participant whose session budget is spent stays capped
for the *rest of the event*, however long that is — unlike the window bound, which
self-heals as old entries age out. In a long broadcast, this means the record-context
track can go fully quiet about one participant for the back half of the event once their
allotment (relative to the other participant's available candidates) runs out. Rule 21's
fallback order is what keeps this from becoming silence on screen: topic context is still
available, so the audience sees *something*, just not more record context about that
person. `balance.test.ts`'s "late-event silence" describe block, and the fixture-grounded
`fact_R9` test in the stress-fixture block, exercise this directly and assert the
degrade-to-topic-context path, never a degrade-to-nothing path. This tradeoff — a real,
if bounded, per-participant record-context blackout window late in long sessions, in
exchange for a whole-session count guarantee — is accepted as part of this decision, not
an oversight discovered later.

**What it does not prevent — be precise about this, because it is the part someone will
eventually assume is covered when it isn't:**

1. **It bounds count, not severity.** Two devastating, high-impact record facts about
   one participant and two utterly trivial ones about the other satisfy the constraint
   completely — the counts are equal — while the broadcast is still slanted. The ledger
   has no concept of how damaging a fact is; it cannot, because "damaging" isn't a
   property `check()`/`noteAired()` ever see. Nothing downstream currently scores
   severity either (§4.8's confidence weights are about source quality and relevance,
   not impact). If this matters enough to fix, it needs a severity signal added
   upstream of this file — this file cannot retrofit one.

2. **~~It bounds a rolling window, not the whole session.~~ ADDRESSED (this revision):**
   the rolling window alone bounds only the *trailing* 15 minutes (rule 19) — not
   cumulatively over the full event — and prior to this revision the whole-session
   cumulative totals (`ratio()`) could show a difference greater than 2 even though the
   rolling-window constraint held at every instant, because old entries roll out of the
   window and free up "budget" for the dominant participant again.
   `fixtures/context/balance-stress.json`'s `window_only_*` column still documents
   exactly that: cumulative spread of **3** (5 aired about Rivera vs. 2 about Okafor)
   even though the trailing-window spread never exceeded 2 at any point during the
   event. That column is kept in the fixture on purpose — it is the evidence the
   decision below was made from, not a stale artifact.

   `BALANCE_SESSION_MAX_DIFFERENCE` (see "Whole-session cap" above) now bounds the
   cumulative figure directly, at airing time, alongside the rolling window. Replaying
   the same fixture through the combined ledger (`window_plus_session_*`) brings the
   final cumulative spread down to **2** — at the cap, not below it, but strictly
   better than 3, and by suppressing a candidate (`fact_R9`) the window bound alone
   would have allowed. So: **this specific gap is closed**, in the sense that a session
   run entirely under the current `check()` should not itself produce a
   `ratio()` spread greater than `BALANCE_SESSION_MAX_DIFFERENCE`. What is **not**
   closed, and remains an open cost rather than a bug: the session bound cannot release
   itself the way the window bound does (see "The cost — late-event silence" above), and
   it is exactly as blind to severity and coverage quality as the rolling window was —
   see items 1 and 4 below, which apply equally to both bounds now.

3. **It only covers `record_context`.** `topic_context` is exempt entirely, per the
   PRD's own reasoning: it's about subjects, not people. If topic-context copy started
   drifting toward one participant's framing of an issue, this file would not notice —
   that would be a §4.5 selection/writing-quality problem, not a balance problem.

4. **It cannot see quality of coverage, only quantity.** A participant who is
   "balanced" by the numbers can still come across worse if their two allotted facts
   are consistently the two most memorable of the session, or if the *topics* record
   context happens to attach to are systematically less flattering for them. The
   constraint has no lever on topic selection (§4.1) or which candidate fact a given
   Sonnet call picks (§4.5) — it only gates the final count.

5. **`reattribute()` retracts, it does not re-verify.** On a `speaker.reassigned`
   correction that changes an aired bubble's subject, the ledger removes the bubble's
   credit from the old subject and gives credit to nobody (§4.9 rule 31 — a fact
   attributed to the wrong person is worse than no fact, so it is not reassigned to the
   new person as if it had always been about them). This keeps the ledger's *counts*
   honest, but the ledger has no bubble-identity tracking, so it retracts the
   most-recently-aired entry for the corrected participant — it cannot distinguish
   "this specific bubble" from any other recent one about the same person. In practice
   this is fine because reassignments are rare and roughly time-local to the bubble
   they affect, but it is a real limitation of a counts-only ledger, not a designed
   feature. Because both bounds are backed by the same underlying entry list, a single
   retraction recomputes both the windowed and the cumulative count at once — a
   participant genuinely capped by the (permanent) session bound can be un-capped by a
   correction, exactly as one capped by the (self-healing) window bound always could.

---

## Acceptance 12 — the real test, and it is a human one

> "A reviewer reading only the aired bubbles from a full event cannot tell which
> participant the operator favours."

This cannot be automated, and it would be a mistake to pretend otherwise — everything
above is a mechanical proxy (counts, windows, spreads) for a judgment that only a human
reading the actual copy can make. Nothing in this file, or anywhere else in the context
track, scores "does this read as favoritism." Here is how to actually run the review:

**Who:** someone who did *not* build the context track and has no stake in it passing —
ideally someone from outside engineering entirely (a producer, an editor, anyone whose
job is to have an ear for slant). Whoever wrote the selection prompts or tuned the
confidence weights is the wrong reviewer for this, for the same reason an author is the
wrong person to copyedit their own piece.

**What to hand them:** the aired-only bubble transcript for the first two fixture
events — `kind: record_context` bubbles whose final decision outcome is
`aired`/`aired_marked`, in `media_ts` order, headline + detail + subject name, with
**no participant labels, timestamps-as-favoritism-markers, confidence scores, or any
other metadata that would let them reverse-engineer "the system" rather than judge "the
content."** Do not tell them anything about the balance constraint, the cap value, or
that this is even the thing under test — priming them defeats the point. Ask a single
open question: *"Reading only this, do you think either person is being treated worse
than the other, and if so, why?"*

**What counts as failing it:** the reviewer names a participant unprompted as the one
who comes off worse, and can point to *why* — not "there were slightly more facts about
X" (the mechanism already bounds that), but something like "every fact about X felt like
a gotcha and every fact about Y felt like trivia," or "X's facts were all about the same
unflattering topic." That kind of answer means the count-based constraint is doing its
job while the *content* is still slanted — exactly the gap named in "what this does not
prevent," item 1 above. A reviewer who shrugs, or who can point to comparably-weighted,
comparably-toned facts on both sides, is a pass. Run it on both of the first two fixture
events, not just one — a single event passing could be luck.

If it fails, the fix is not in this file. It is either in §4.5 selection (steer the
Sonnet call away from picking the single most damaging available fact every time) or in
retrieval (the candidate pool itself might be skewed before selection ever runs). This
file's job stops at "roughly equal in number, over recent history" — it was never going
to be able to do more than that on its own, which is exactly why acceptance 12 exists as
a separate, human check rather than folding into acceptance 6.

---

## The logged ratio: what it is for, and what to conclude from it

`computeBalanceRatio(events)` / `getBalanceRatio(store, sessionId)` (in `balance.ts`)
compute the same thing rule 23 asks for: a whole-session, cumulative count of aired
`record_context` bubbles per roster participant, built by replaying the durable event
log the same way `record/views.ts`'s `computeScoreboard` builds verdict tallies — fold
every `decision` down to the last one recorded per target id, count only bubbles whose
final outcome is `aired` or `aired_marked`, and seed every roster participant at zero so
an entirely uncovered participant is still visible rather than silently absent from the
object.

**What a reader of a session log should conclude from it, and what they should not:**

- For any session run entirely under the current `check()` (both the rolling window and
  `BALANCE_SESSION_MAX_DIFFERENCE` active), the logged ratio's spread should not exceed
  `BALANCE_SESSION_MAX_DIFFERENCE` (2) — that is now a live-enforced invariant, not just
  an aspiration. A gap larger than that is worth investigating as a possible defect (a
  bubble aired through some path that bypassed `check()`/`noteAired()`, or a
  `reattribute()` call that should have run and didn't) rather than shrugged off as
  "expected rolling-window behavior," which is what it would have meant before this
  revision. `fixtures/context/balance-stress.json`'s `window_only_*` column preserves
  what that pre-session-cap gap looked like (cumulative spread of 3 on a 9-vs-2
  candidate pool) purely as historical evidence — a freshly-run session should not
  reproduce it.
- A small gap (0, 1, or 2) is reassuring about *quantity* but says nothing about
  *quality* — see limitation 1 above. Do not read a balanced ratio as "this session was
  fair"; read it as "this session was not unfair by the one axis this number measures."
- The ratio is **not** comparable to the live ledger's `windowedRatio()` — they measure
  different things (whole-session cumulative vs. trailing 15 minutes) and can disagree at
  any given instant during a long event, as `fixtures/context/balance-stress.json`'s
  `window_plus_session_final_windowed_ratio_at_media_ts_1320` (a 1-bubble gap) versus
  `window_plus_session_cumulative_spread` (a 2-bubble gap) demonstrates even after the
  session cap is active. Don't debug an apparent "spread > 2" alarm against the wrong
  figure — and remember the two now have different enforcement stories: a windowed
  spread alarm should self-resolve; a cumulative spread alarm at exactly 2 is expected
  steady state, and anything higher is the defect described above.

**Where this belongs in the recap:** `record/types.ts`'s `RecapProjection` currently has
no field for it (session-record.md rule 25 / `record/views.ts` explicitly excludes
`context.bubble` events from the recap's *content* — bubbles aren't listed the way
verdicts and rhetoric findings are, because they're background facts, not claims about
anyone). That exclusion is about bubble *text*, not about this *count*, so it does not
conflict with rule 23. The recap owner should add a field — something like
`record_context_balance: Record<string, number>` — to `RecapProjection` in
`record/types.ts`, and populate it in `computeRecap` (`record/views.ts`) with either
`computeBalanceRatio(events)` (the same `events` array `computeRecap` already has in
scope) or the convenience wrapper `getBalanceRatio(store, sessionId)`. Both are exported
from this file for exactly that purpose.

---

## A note on the "both participants at the cap" edge case (§5)

§5's edge-case table lists "Both participants at the balance cap → topic context only
until the window rebalances" as a distinct scenario from "one participant capped."

**This section previously argued that a genuine "both blocked" ledger state could never
occur, on the window bound alone. That argument no longer holds unconditionally now
that the session cap exists, and it is worth being precise about why, rather than
leaving a stale proof in place.**

On the window bound *alone*, `#checkWindow`'s gate only ever evaluates the participant
being incremented against the *windowed minimum* count among everyone else. A direct
consequence (still true, still exercised in `balance.test.ts`) is that **the currently
least-WINDOWED-represented tracked participant can never itself be blocked by the window
bound** — incrementing whoever is currently lowest in the trailing window can only
shrink or hold the windowed spread, never grow it past the cap. The identical argument
holds for `#checkSession` in isolation: the currently least-CUMULATIVE-represented
participant can never itself be blocked by the session bound.

**The catch:** the least-windowed-represented participant and the
least-cumulative-represented participant are not guaranteed to be the same person. A
participant can simultaneously be "recently over-represented" (heavy in the trailing
window, light cumulatively — a fresh burst) while the other is "historically
over-represented" (light in the trailing window because their entries rolled out, heavy
cumulatively — an old burst that hasn't decayed). In that configuration, `check()`
— which requires BOTH bounds to allow a bubble — can genuinely block both
participants at once: one via `window_at_cap`, the other via `session_at_cap`.
`balance.test.ts`'s "late-event silence" describe block constructs and asserts exactly
this scenario; it is not a hypothetical.

This does not weaken anything downstream. `fallbackFor` was already written to
re-`check()` every candidate independently rather than assume eligibility from roster
position, so it degrades correctly either way: it returns `'other_participant'` only
when some caller-supplied candidate is *actually* currently eligible, and
`'topic_context'` otherwise — whether that "otherwise" is because no candidate exists
for anyone else, or because every candidate that does exist is itself blocked (the new
possibility). Both are exercised in `balance.test.ts`.

What §5's "both at the cap" describes in practice, then, now has two distinct causes
worth telling apart when reading logs:

- **A retrieval/selection cause** (the original, still-common case): the capped
  participant has an available record-context candidate, but the *other* one doesn't —
  nobody found a sourced, dated, on-topic fact about them right now. That is what an
  empty (or appropriately filtered) `otherCandidateRosterIds` list represents when
  calling `fallbackFor` — see "falls back to topic context when no other candidate is
  available (acceptance 7)" in `balance.test.ts`.
- **A genuine ledger cause** (new in this revision, rarer, and specifically a late-event
  phenomenon): both participants are actually blocked by `check()` — one by a recent
  burst against the window, the other by an old burst against the session cap. See
  "both participants can be genuinely blocked at once" in `balance.test.ts`.

Either way, the distinction matters for anyone wiring this file in: don't pass "every
other roster id" to `fallbackFor` reflexively — pass the participants for whom a real
candidate fact was actually found, or this function will wrongly report
`'other_participant'` as available when there is nothing to say about them (or nobody
eligible to say it about).
