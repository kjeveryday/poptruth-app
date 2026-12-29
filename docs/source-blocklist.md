# Source Blocklist

**Version:** 1.2.0 · **Effective:** 2026-10-14 · **Machine-readable:** [`source-blocklist.json`](source-blocklist.json)

This is a **public, versioned editorial artifact**, not an implementation constant
(`CLAUDE.md` non-negotiable 3). It will be scrutinised, and it should be.

A domain on this list is excluded from the evidence retrieved to support or refute a
claim on air. **It is not a judgment that the domain is worthless, dishonest, or wrong.**
Several entries publish accurate work. The question this list answers is narrower:

> *Would citing this source on screen, as the evidence for a verdict about a named person,
> be defensible to an audience that distrusts us?*

That standard excludes sources we might personally find reliable, and it excludes them
symmetrically.

---

## Inclusion criteria

A domain is listed only if it meets at least one criterion below. Each entry in the JSON
carries its category, so any listing can be traced to the rule that put it there.

### 1. `user_generated` — the platform is not the author

Content is contributed by users and the domain exercises no editorial responsibility for
factual accuracy. A Reddit thread may contain the truth; it is not a citation for it.

*Note: this excludes the platform as a **source**. It does not exclude material that
originated there and was reported elsewhere.*

### 2. `party_or_campaign` — the publisher is a party to the dispute

Party committees, campaign organisations, and their direct affiliates. These publish to
persuade, which is legitimate, and it disqualifies them as neutral evidence about their
opponents. **Applied to both major US parties and their affiliated organisations.**

### 3. `advocacy` — organised around a policy position

Organisations whose purpose is advancing a specific position. Their research may be
sound; citing it as neutral evidence on a contested question is not defensible. Listed
across the political spectrum.

### 4. `hyperpartisan_commentary` — opinion presented as reporting

Outlets whose political framing is not separated from their factual reporting. The test
applied is structural: does the outlet maintain a visible distinction between news and
opinion, and does its reporting survive contact with outlets that disagree with it?

**This is the most contestable category on the list and the one most likely to be
challenged.** See *Known asymmetries* below.

### 5. `state_controlled` — editorial control by a government

State media and government military/ministry domains where editorial independence is
absent. Listed regardless of which government.

### 6. `conspiracy_or_fabrication` — a documented record of fabricated claims

Outlets with a repeated, documented history of publishing fabricated or unfounded
factual claims. This is the highest bar on the list and the least contestable.

### 7. `health_misinformation` — documented medical misinformation

Separated from category 6 because the harm profile differs and the sourcing question
arises in a distinct context.

### 8. `document_scraper` — republished content, unstable provenance

Document-hosting and slide-scraping sites that republish material without provenance. A
PDF on one of these cannot be attributed to a publisher, so it cannot carry a bias
rating or a publication date we trust.

### 9. `seo_artifact` — not a source in any sense

Domains that surfaced in retrieval through search-ranking noise rather than relevance.

### 10. `reference_mirror` — republishes another reference work

*Added in 1.1.0.* Sites that republish another reference work's text, an encyclopedia
(usually Wikipedia) wholesale or with automated reformatting, with no editorial control of
their own. A citation to one is a citation to the original at second hand, with an unstable
copy date and no way to tell which revision was copied. **Prefer the original:** the
reference work itself stays admissible, the mirror does not. The criterion is about what the
site does, so it applies to mirrors of any reference work, not to any one of them.
Eight domains are listed, two of which surfaced in the first real debate (`wikiwand.com`,
`notablewiki.org`); the others are widely documented Wikipedia mirrors listed on the same
criterion and not yet observed in retrieval.

### 11. `cable_news_channel` — reporting and hosted opinion at indistinguishable URLs

*Added in 1.2.0, as a stopgap.* A cable news channel and its website, as a class. Most of
such a channel's schedule is hosted opinion and analysis programming, and its site publishes
that programming alongside reporting at URLs that cannot be reliably told apart, so a
citation cannot be checked to be reporting rather than commentary. The rule is about format,
not politics, and is identical for every channel of any political lean: `foxnews.com`,
`foxbusiness.com`, `cnn.com`, `msnbc.com` and its successor `ms.now`, `cnbc.com`,
`newsnationnow.com`. (`newsmax.com` and `oann.com` were already listed under category 4.)
Broadcast networks' news divisions (`nbcnews.com`, `cbsnews.com`, `abcnews.go.com`) are not
cable channels and are not covered.

**This category is temporary.** The approved-sources list (`source-allowlist.md`) admits
these outlets' news reporting and excludes their opinion and commentary sections by URL path.
That finer rule can only be applied there, so this category is removed in the same release
that makes the approved-sources list the default policy. Prompted by the sixth real run,
where `foxnews.com` appeared as a receipt.

### 12. `generated_reference` — a reference work written by a generative model

*Added in 1.2.0.* A reference work whose articles are written or rewritten by a generative
model rather than by accountable human editors. Its text cannot be traced to an author or an
editorial process, so citing it is citing the model. This is distinct from category 10: a
mirror copies a reference work; this is the reference work. Human-edited encyclopedias stay
admissible. One domain: `grokipedia.com`, which appeared as a receipt in the sixth real run.

---

## Class rule: interested sources

*Added in 1.1.0.* Categories 2 and 3 list party committees and advocacy organisations **by
name**, and a list of names cannot be complete: in the first real debate a claim about a
rival's private phone call was rated on a repost by an advocacy organisation that campaigns
for the claimant's side, and it was not on this list. So the exclusion is also stated as a
class, applied by rule.

**Criterion.** A site that exists to advocate for a candidate, a party or a cause in the race
or election being covered: a campaign's own site, a party committee, a political action
committee, or an organisation that endorses candidates or fundraises in electoral politics.
It is applied to every party and every cause alike, and to a participant's own address in
either direction.

**What happens to such a source.** It is **admitted but marked `interested`**, not blocked.
It may be shown, and the lenses see it with a note saying what it is, but it can **never be
the basis of a receipt** (the quote a verdict stands on), and if every source with text is
marked, the claim ends unrated (`claim.unrated`, reason `only_interested`). The same mechanics
apply to a source that only reports the claimant's own words (`self_reported`; see
`server/src/verdict/independence.ts`).

**Why mark and not block.** A class defined by pattern will misfire. If it blocks, a
misfire silently removes a source nobody can see was removed; if it marks, the cost of a
misfire is one receipt and the source stays visible with the reason. Some sources of this
class are also the primary record of a narrow thing (a campaign's platform page for "what is
X's position", a committee's own filing), where visible-but-not-a-receipt is the honest
treatment. Named entries in categories 2 and 3 remain blocked outright, as before.

**How it is detected** (`interested_class` in the JSON, plus the session):

1. *Name pattern.* A domain label of the form `<name>for<office>` or `<name>4<office>`
   (`janedoeforsenate`, `sam-roe-4-congress`), with at least four characters before the joiner;
   offices: senate, congress, house, governor, president, mayor, assembly, council, sheriff,
   judge, attorneygeneral. A label that is, or ends in, `pac` or `superpac`.
2. *A participant's own address.* A session knows its roster: a label equal to a
   participant's full name (`danacalloway`), their surname with a year (`calloway2026`), or a
   member of Congress's official page (`calloway.house.gov`, `.senate.gov`). For a
   claim by that participant it is also marked `self_reported`; for their rival's claim it is
   `interested`.
3. *Declaration.* The operator can name domains at session start (`--interested-domains`);
   they and their subdomains are marked. Declared domains are recorded in `session.created`.

**What a generic detector can and cannot catch.** It reads a domain's *name*, not what the
organisation does. It catches sites called `<name>for<office>` and `…pac`, and a participant's
own sites. It cannot catch an advocacy group, union, or issue organisation whose domain says
nothing about politics, and it cannot catch a reposting site. Those are caught only if they
are on this list by name (categories 2 and 3) or declared for the session. Do not read an
absence of the `interested` mark as a finding of independence.

**Symmetry.** Nothing in the rule refers to a party, a position or a side. The patterns are
the same for any name; the party committees added to category 2 in 1.1.0 are two per side
(`dccc.org`, `dscc.org` / `nrcc.org`, `nrsc.org`); a test applies the rule to a pair of rivals
and checks that swapping them swaps the result.

---

## Known asymmetries — read this before citing the list

We would rather state these plainly than have them found.

1. **Category 4 is a judgment call and the counts are not symmetric.** Of 36
   hyperpartisan-commentary domains, **21 are right-of-centre and 15 are
   left-of-centre**. Two things are both true: the list was assembled by observing what
   actually surfaced in retrieval for US political claims, and a 21/15 split invites the
   conclusion that the criteria were applied unevenly. **This is flagged as an open
   review item, not defended.** Anyone auditing this list will compute that ratio, so it
   is stated here rather than left to be discovered.

2. **Some category 4 entries are conventional magazines with real newsrooms**, not
   fringe sites. `nationalreview.com` is the clearest case. Its inclusion reflects the
   "would citing this be defensible" standard rather than a claim about accuracy, and
   reasonable people will disagree.

3. **Category 3 lists civil-liberties and civil-rights organisations** alongside policy
   advocacy groups. These organisations often produce the most rigorous available
   research in their areas. They are excluded as *neutral evidence* on contested
   questions, which is a narrower claim than it may appear.

4. **Two congressional committee subdomains are listed** because they are the minority or
   majority party's committee communications, not neutral government records.
   Non-partisan government sources — BLS, CBO, GAO, CRS, the Federal Register — are
   **not** blocked and are preferred evidence.

5. **`youtube.com` is blocked as a citation** while remaining a primary ingest source for
   the events we analyse. That is deliberate and not a contradiction: we transcribe from
   it, we do not cite it as evidence.

---

## What this list does not do

- It does not filter what a speaker may say. Claims are evaluated regardless of origin.
- It does not filter the **event feed**. Only retrieved evidence.
- It does not rank sources. Ranking and bias annotation are separate, and a source can be
  unblocked and still carry a bias rating shown on screen.
- It does not encode "true" and "false" publishers. It encodes *citability on air*.

---

## Amendment process

1. Changes are proposed against a specific criterion, with the reasoning recorded.
2. Every change is dated in the changelog below and increments the version.
3. Removals are held to the same standard as additions — a domain leaves the list when it
   no longer meets the criterion that put it there, not because it became agreeable.
4. The list is versioned with the pipeline. A session record notes the blocklist version
   in force, so any past verdict can be evaluated against the policy that produced it.

---

## Open review items

| Item | Status |
|---|---|
| Advocacy organisations with non-political domain names (the class rule cannot see them) | **Open.** Needs a symmetric, criterion-based enumeration (for example: organisations registered with the FEC as PACs, or that file as 501(c)(4)/527 and endorse candidates), applied to both sides in one change. Not done on judgment. |
| Category 4 left/right count asymmetry | **Open.** Needs an explicit balance review before first broadcast. |
| `nationalreview.com`, `thenation.com`, `motherjones.com` — established magazines in category 4 | **Open.** Decide whether category 4 should split into "hyperpartisan" and "ideological but editorially separated". |
| `adl.org`, `aclu.org`, `cair.com`, `ajc.org` — rights organisations in category 3 | **Open.** Confirm the criterion is applied consistently across issue areas. |
| `gov.il` / `idf.il` listed under category 5 while other governments' ministry domains are not | **Open.** Either broaden the category to all government ministry domains in contested disputes, or narrow it. Currently inconsistent. |
| `bostonkravmaga.com` | Retained as category 9. Verify it still surfaces before keeping it. |

---

## Changelog

| Version | Date | Change |
|---|---|---|
| 1.2.0 | 2026-10-14 | Added category 11 `cable_news_channel` (7 domains: `foxnews.com`, `foxbusiness.com`, `cnn.com`, `msnbc.com`, `ms.now`, `cnbc.com`, `newsnationnow.com`), a stopgap applied as a class to every lean and removed when the approved-sources list becomes the default. Added category 12 `generated_reference` (`grokipedia.com`). Domain count 109 → 117. No domain removed. Prompted by the sixth real run, which showed `foxnews.com` and `grokipedia.com` as receipts. |
| 1.1.0 | 2026-10-13 | Added category 10 `reference_mirror` (8 domains: `wikiwand.com`, `notablewiki.org`, `wikimili.com`, `alchetron.com`, `wiki2.org`, `wikizero.com`, `explained.today`, `thereaderwiki.com`; criterion: republishes another reference work without editorial control; the original stays admissible). Added `dccc.org`, `dscc.org`, `nrcc.org`, `nrsc.org` to category 2 (`party_or_campaign`): congressional and senatorial party committees were missing, two per side. Added the class rule for interested sources (`interested_class`), which marks rather than blocks. Domain count 97 → 109. No domain removed. Prompted by the first real debate, where a Wikipedia mirror, a scraper of it and an advocacy repost were cited. |
| 1.0.0 | 2026-07-31 | Initial publication. 97 domains ported verbatim from `BLOCKED_DOMAINS` in `service-worker-ex.js`, categorised against the criteria above. **No domain was added or removed in this version** — categorisation only, so the port is auditable against the original. Open review items recorded rather than silently resolved. |
