# Source Allowlist (approved-sources mode)

**Status: DRAFT, not approved.** · **Version:** 0.2.0 · **Machine-readable:** [`source-allowlist.json`](source-allowlist.json)

This is a **public, versioned editorial artifact**, the counterpart of the
[source blocklist](source-blocklist.md) (`CLAUDE.md` non-negotiable 3). The blocklist says what may
**not** be cited. This list, when a session runs in allowlist mode
(`--source-policy allowlist`), says what **may**: a source must be on this list **and** not on the
blocklist. The default mode is still the blocklist alone, until the owner approves a list.

0.2.0 is written to be approved **line by line**. Every listed domain has been checked against its
tier's criterion, and the evidence is in the [verification table](#verification-table). Where the
criterion is ambiguous, or the evidence could not be read, the row says `unsure` and why. Those
rows are left for the owner to decide.

---

## Decisions the owner has made (recorded in 0.2.0)

1. **All three tiers count as approved sources:** official records (tier 1), wire services and
   IFCN-verified fact-checkers (tier 2), and news organisations (tier 3).
2. **Cable news is admitted for its news reporting, with opinion excluded.** This reverses
   0.1.0, which excluded cable news channels as a class (`cable_news_channel`). That class is
   withdrawn. `foxnews.com`, `foxbusiness.com`, `cnn.com`, `msnbc.com`, `ms.now`, `cnbc.com` and
   `newsnationnow.com` are tier-3 entries under the **same rule as every tier-3 outlet**. Each one
   also excludes its own opinion, hosted-show, video and transcript sections by URL path. The
   segments were found by reading each site's own URL structure; see
   [Cable news channels](#cable-news-channels).

## Judgment calls still open for the owner

1. **The `unsure` rows.** 39 of 71 domains are `unsure`. Each row gives a reason code
   ([key](#reason-codes-for-unsure)), so the calls can be made by group:
   - Can the owner open a page the automated check could not read?
   - Does a leaky opinion path disqualify an outlet?
   - Does a domain that mixes records with an administration's statements still count as tier 1?
2. **A path rule leaks** wherever an outlet files opinion at the same kind of URL as news. This
   was confirmed for NPR, the WSJ, Roll Call, CBS News, ABC News, Fox Business, CNBC and
   NewsNation, and for CNN's "Analysis" pieces. Excluding the domain loses its reporting. Admitting
   it lets some opinion through. The same answer has to apply to all of them.
3. **Tier 1 by domain admits whatever else the domain carries.** On several department domains
   most of what is published is the sitting administration's statements (code `T1-STATEMENTS`).
   The narrower alternative is to list the statistical unit's own subdomain instead (proposal
   P1-B).
4. **Local and state sources are still declared per event** (tier 4). State election authorities
   are a proposal, not a list entry (see P1-C).

---

## Tiers and their criteria

Each criterion is written to apply identically to an outlet of any political lean. A source is in a
tier because of what it **is and does**, never because of what it has said.

### Tier 1 — primary and official records

A government statistics office, legislature, court, election authority or agency, publishing its
own data, votes, rulings, filings or rules. The record itself, not a report about it. Applies to any
government and any administration. A participant's own official page is a record of what that
participant says, and the independence rule (`self_reported`) handles it; it is not a tier-1 record
of anything else.

### Tier 2 — wire services and verified fact-checkers

A news wire whose product is distributed to other newsrooms, or a fact-checking organisation that is
a verified signatory of the IFCN Code of Principles (checked against the live list). Judged on
function and published standards, never on conclusions reached.

### Tier 3 — news organisations

An organisation whose primary output is reported news, that publishes a corrections policy and
corrects in public, and that separates news reporting from opinion. Admitted **for its reporting
only**. Any URL with one of these path segments is off-list, for every outlet: `opinion`,
`opinions`, `editorial(s)`, `commentary`, `commentaries`, `column(s)`, `columnist(s)`, `op-ed`,
`oped`, `perspective(s)`, `viewpoint(s)` and `letters`. Some outlets carry opinion, hosted-show,
video or transcript sections under other names. Those segments are excluded **for that domain**
by the same rule, and the reason is in the JSON entry's `note`. Per-domain segments in 0.2.0:

| Domain | Extra excluded segments | Why |
|---|---|---|
| `theguardian.com` | `commentisfree` | The Guardian's opinion section ([fetched](https://www.theguardian.com/commentisfree), labelled "Opinion"). |
| `politico.com` | `magazine` | Opinion is filed under `/news/magazine/`. This also drops the magazine's reported features. |
| `csmonitor.com` | `the-home-forum` | The daily religious column "A Christian Science Perspective". |
| `nbcnews.com` | `msnbc`, `think` | Kept from 0.1.0: MSNBC programming and the Think opinion section. Not re-verified. |
| The seven cable domains | see [Cable news channels](#cable-news-channels) | Opinion, shows, video, transcripts. |

Matching is by whole path segment, so `/news/opinionated-ruling` is not caught.
**Subdomains of a listed domain are admitted** and cannot be excluded except by path. For example,
`video.foxnews.com/v/…` is caught only because `v` is excluded.

### Tier 4 — declared for the event

Domains the operator approves for one event: local papers of record, state and local agencies,
anything a national list will miss. Declared at session start with `--allow-domains a.com,b.org`
or in the dossier (`source_policy.allowed_domains`). Subdomains match. They are recorded in
`session.created`, so a past verdict shows the declaration it was made under. A declared domain
already on the list keeps the list's better tier. Tier 4 has no criterion of its own beyond the
operator's judgment, **which is why it is recorded and why the blocklist still applies to it**.

---

## Cable news channels

Admitted in tier 3 by the owner's decision, under the tier-3 rule and with the same scrutiny for
every channel, whatever its lean. For each site, the URL structure was read from the site itself
and in most cases from its own XML sitemaps, which list every published URL. Each proposed
segment list was then tested against those real URLs:

- foxnews.com: the news sitemap (294 URLs).
- cnn.com: the news sitemap (221 URLs) plus the home page.
- ms.now: every post-sitemap URL (104,524).
- cnbc.com: the news sitemap (158 URLs).
- newsnationnow.com: September 2026 (4,552 URLs).

| Domain | Excluded segments, beyond the tier-wide list | Evidence checked | Known leaks (what path exclusion cannot remove) |
|---|---|---|---|
| `foxnews.com` | `video`, `v`, `playlist`, `shows`, `transcript(s)`, `podcast(s)`, `watch`, `fnctv`, `media`, `outkick` and its five `outkick-*` sections, `deals` | [/opinion](https://www.foxnews.com/opinion), [/shows/hannity](https://www.foxnews.com/shows/hannity), [a /transcript/ page](https://www.foxnews.com/transcript/hannity-interview-former-president-donald-trump), [a /media/ host write-up](https://www.foxnews.com/media/dana-perino-shares-how-she-secretly-pushed-back-reporters-during-white-house-briefings), news and video sitemaps | `media` also drops media-industry reporting; that is a deliberate trade, because most of `/media/` is show write-ups. `video` drops news clips. How often host segments are written up under `/politics/` is unverified. |
| `foxbusiness.com` | `video`, `v`, `playlist`, `shows`, `transcript(s)`, `podcast(s)`, `fox-news-opinion`, `media`, `fbntv` | [/opinion](https://www.foxbusiness.com/opinion) (video only), [/fox-news-opinion/ op-ed](https://www.foxbusiness.com/fox-news-opinion/trumps-tariff-critics-trading-overblown-unfounded-fears), [/shows/varney-co](https://www.foxbusiness.com/shows/varney-co) | **2024 op-eds were filed under news sections**, e.g. [an "OPINION" piece at /economy/](https://www.foxbusiness.com/economy/feds-powell-play-politics-keep-job). Whether 2025 and later op-eds all sit under `/fox-news-opinion/` is unverified. |
| `cnn.com` | `video(s)`, `audio`, `podcast(s)`, `show(s)`, `transcript(s)`, `date`, `tv`, `watch`, `brandstories`, `sponsor`, `cnn-underscored` | `transcripts.cnn.com/show/…/date/…`, [/transcripts](https://www.cnn.com/transcripts), [audio](https://www.cnn.com/audio/podcasts/all-there-is-with-anderson-cooper), news sitemap | **"Analysis" pieces use news paths**, e.g. [this one](https://www.cnn.com/2026/10/14/politics/trump-racism-bigotry-republicans-midterms). CNN closed its web opinion section in August 2024; `/opinions` now redirects to the home page. |
| `msnbc.com`, `ms.now` | `watch`, `full-episode`, `transcript(s)`, `video-podcast`, `msnbc-podcast`, `podcast(s)`, `maddowblog`, `deadline-legal-blog`, `news-analysis`, `analysis`, `letter(s)-to-the-editor`, `community-live-qa`, `community-discussion`, `live`, `paid-content`, plus 70 show slugs (full list in the JSON) | [/opinion](https://www.ms.now/opinion), [a MaddowBlog post](https://www.ms.now/rachel-maddow-show/maddowblog/guilfoyle-resigns-ambassador-greece-trump), [a /watch/ clip](https://www.ms.now/morning-joe/watch/joe-slams-vp-vance-for-implying-talarico-is-gay-weird-search-history-comment-2517285955752), show and post sitemaps. `msnbc.com` 301-redirects to `ms.now` with the path kept, so both carry one list. | **Every new show adds a new, unexcluded slug.** The legacy `/msnbc/`, `/top-stories/` and `/all/` archives mix news with some commentary. An allow-prefix rule (`/news/`, `/liveblog/`) would hold better; the mechanism does not have one. |
| `cnbc.com` | `video(s)`, `tv`, `latest-video`, `live-tv`, `live-audio`, `video-ceo-interviews`, `podcast(s)`, `investingclub`, `pro`, `select`, and 20 show and columnist sections (`mad-money`, `squawk-box-us`, … full list in the JSON) | [/opinion/](https://www.cnbc.com/opinion/), [an "Opinion:" piece](https://www.cnbc.com/2026/08/06/demis-hassabis-google-reshuffle-deepmind-role.html), [a Mad Money recap](https://www.cnbc.com/2026/10/08/jim-cramer-diversification-ai-selloff.html), news sitemap | **Op-eds and TV-show recaps are filed at `/YYYY/MM/DD/slug.html`, like news.** One "Op-ed:" piece is tagged "Business News". `media` is not excluded here, because `/media/` is a real news section on CNBC. |
| `newsnationnow.com` | 31 segments: every show section (`cuomo-show`, `on-balance-with-leland-vittert`, `katie-pavlich-tonight`, …), `latest-video`, `full-episodes`, `podcasts-newsnation`, `radio`, `audio`, `network`, `newsnation`, `press`, `sponsored` (full list in the JSON) | [/opinion/](https://www.newsnationnow.com/opinion/), [an opinion piece under /business/your-money/](https://www.newsnationnow.com/business/your-money/mortgage-rent-paying-nerdwallet-home/), [a show write-up under /politics/](https://www.newsnationnow.com/politics/security-agencies-response-israeli-plane-hijacking/) | **Opinion is filed under news sections** (`/business/your-money/`, `/religion/`; only the page metadata says "Opinion"). Show write-ups appear under `/politics/`. New shows add new slugs. |

The same scrutiny gives the same three findings for every channel:

1. Video, transcript, podcast and show pages separate cleanly.
2. Opinion separates only where the site files it under its own path.
3. **No channel has a corrections policy that could be found and read.** `cnbc.com/corrections/`
   exists, but its content loads in the browser and could not be read.

The leaks cut both ways by lean: Fox Business and CNBC both file op-eds as news, and CNN's
Analysis and MS NOW's show blogs are both commentary at news-like paths.

**Newsmax and OAN are not on this list.** `newsmax.com` and `oann.com` are on the blocklist under
category 4 (`hyperpartisan_commentary`), and the blocklist always wins. 0.2.0 neither adds them
nor changes the blocklist's position on them.

**Coupled to blocklist 1.2.0.** Blocklist 1.2.0 blocks the seven cable domains as a stopgap
(category 11, `cable_news_channel`). The blocklist applies in every mode, so **in allowlist mode
these seven stay blocked** until category 11 is removed. That removal belongs in the release that
makes this list the default policy. It cannot come earlier: in blocklist mode nothing excludes
opinion paths, so removing category 11 first would admit these sites' opinion and show pages
wholesale. This document does not change the blocklist.

---

## Verification table

**Checked 2026-10-14, read-only.** Each row says how the evidence was read:

- **F**: the page was fetched and read.
- **S**: search-result snippet only.
- **3P**: a real URL found on a third-party page that was fetched.
- **U**: unverified, because the site refused the automated reader and no other route reached it.

IFCN status comes from the [live signatory list](https://ifcncodeofprinciples.poynter.org/signatories),
read through the API that page loads. The list returned 226 organisations: 143 Verified, 39 In
Renewal, 44 Expired.

**Verdicts.**

- `pass`: the evidence was read and meets every part of the criterion.
- `fail`: read evidence shows a part of the criterion is not met.
- `unsure`: the criterion is ambiguous for this domain, or the evidence could not be read. A
  corrections policy that was *not found* is `unsure`, not `fail`, for every outlet alike.

### Reason codes for `unsure`

| Code | Meaning |
|---|---|
| `T1-STATEMENTS` | A department or agency domain where much of what is published is the sitting administration's statements, beside its records. Listing by domain admits both. |
| `T1-MIXED` | The domain hosts content that is not the body's own record (public comments, third-party papers). |
| `T1-INTERGOV` | An intergovernmental organisation, not "a government". Whether the criterion includes it is the owner's call. |
| `T3-FORMAT` | The domain's primary output may not be reported news (the domain carries all of a broadcaster's output, or unedited coverage). |
| `T3-CORRECTIONS` | No published corrections policy was found on the pages checked. One may exist elsewhere, e.g. a parent company's site. |
| `T3-LEAK` | The outlet labels opinion, but files some of it at news-like paths, so the path rule lets it through. |
| `UNREAD` | The site refused automated reading; the owner can open the evidence URL. |

### Tier 1 (36): 19 pass, 17 unsure, 0 fail

| Domain | Evidence | Read | Verdict | Note |
|---|---|---|---|---|
| bls.gov | https://www.bls.gov/data/ | F | pass | CPI, CES, CPS series. |
| bea.gov | https://www.bea.gov/data | F | pass | GDP, income, trade accounts. |
| census.gov | https://www.census.gov/data.html | F | pass | ACS, QuickFacts, data.census.gov. |
| cbo.gov | https://www.cbo.gov/about/overview | F | pass | CBO's own cost estimates and projections. |
| gao.gov | https://www.gao.gov/about | F | pass | Audit reports and legal decisions. |
| congress.gov | https://www.congress.gov/about · https://www.congress.gov/congressional-record | F | pass | Bills and the Congressional Record. Also hosts CRS reports (analysis of the record), and the Record's "Extensions of Remarks" are members' own statements. |
| govinfo.gov | https://www.govinfo.gov/app/collection/crec · https://www.govinfo.gov/app/collection/budget | F | pass | Official Congressional Record, Federal Register PDF, US Code, Budget of the U.S. Government. |
| federalregister.gov | https://www.federalregister.gov/reader-aids/government-policy-and-ofr-procedures/about-this-site | F | pass | The site calls itself an "unofficial informational resource"; the official edition is on govinfo.gov. The rules it carries are the record. |
| regulations.gov | https://www.regulations.gov/user-notice | F | unsure | `T1-MIXED`: dockets include public comments anyone can submit, anonymously, beside agency rules. |
| supremecourt.gov | https://www.supremecourt.gov/opinions/opinions.aspx | F | pass | Slip opinions, dockets, transcripts. |
| uscourts.gov | https://www.uscourts.gov/about-federal-courts/court-role-and-structure/court-website-links | F | pass | Every federal court's own site is a subdomain. |
| fec.gov | https://www.fec.gov/data/ | F | pass | Filings are self-reported by committees: a record of what was filed. |
| eac.gov | https://www.eac.gov/research-and-data | F | pass | EAVS datasets. |
| federalreserve.gov | https://www.federalreserve.gov/data.htm | F | pass | Board statistical releases. |
| treasury.gov | https://home.treasury.gov/ | F | unsure | `T1-STATEMENTS`: home page about half press releases. Records are on `fiscaldata.treasury.gov` (a covered subdomain). |
| irs.gov | https://www.irs.gov/statistics | F | pass | Statistics of Income. |
| cdc.gov | https://www.cdc.gov/nchs/about/index.html | F | unsure | `T1-STATEMENTS`: NCHS vital statistics are a record; the agency's guidance pages are its statements and share the domain (NCHS is a path, so it cannot be listed alone). |
| nih.gov | https://pubmed.ncbi.nlm.nih.gov/about/ · https://pmc.ncbi.nlm.nih.gov/about/nihpreprints/ | F | unsure | `T1-MIXED`: PubMed and PMC carry third-party journal papers and preprints, which would get tier-1 status. NIH's own records (e.g. reporter.nih.gov) are a small share. |
| ssa.gov | https://www.ssa.gov/oact/TR/ | F | pass | Trustees Reports. |
| fbi.gov | U: needs manual check, https://www.fbi.gov/ (bot check) · https://cde.ucr.cjis.gov/ (F) | U | unsure | `UNREAD`, `T1-STATEMENTS`: the FBI's crime data is on `cde.ucr.cjis.gov`, which fbi.gov does not cover. |
| justice.gov | https://www.justice.gov/news | F | unsure | `T1-STATEMENTS`: the news page is nearly all press releases (allegations in the department's words). Some records (e.g. OLC opinions) share the domain. BJS data is on `bjs.ojp.gov`, not covered. |
| usda.gov | https://www.usda.gov/ | F | unsure | `T1-STATEMENTS`: home page led by administration messaging. NASS and ERS are subdomains. |
| energy.gov | https://www.energy.gov/ | F | unsure | `T1-STATEMENTS`: mostly press and leadership messaging; energy data is on eia.gov (listed). |
| eia.gov | https://www.eia.gov/about/ | F | pass | Independent energy statistics agency. |
| epa.gov | https://www.epa.gov/data | F | unsure | `T1-STATEMENTS`: data verified; the share of press was not checked. Held to the same test as the other department domains. |
| hud.gov | https://www.hud.gov/ · https://www.huduser.gov/portal/about/pdrabout.html | F | unsure | `T1-STATEMENTS`: home page is press. HUD's data is on `huduser.gov`, not covered. |
| ed.gov | https://www.ed.gov/ · https://nces.ed.gov/about/ | F | unsure | `T1-STATEMENTS`: home page led by administration messaging. NCES is a subdomain. |
| dol.gov | https://www.dol.gov/ | F | unsure | `T1-STATEMENTS` (low): mostly services and programme pages; press share not measured. Labor statistics are on bls.gov. |
| hhs.gov | https://www.hhs.gov/ | F | unsure | `T1-STATEMENTS`: mainly department messaging. Its agencies' records are on their own domains (cdc.gov, cms.gov, nih.gov, fda.gov). |
| cms.gov | https://www.cms.gov/data-research · https://www.cms.gov/reportstrustfunds/ | F | pass | Medicare Trustees Report and data. `data.medicaid.gov` is a separate domain, not covered. |
| va.gov | https://www.va.gov/vetdata/ | F | pass | National Center for Veterans Analysis and Statistics. |
| clerk.house.gov | https://clerk.house.gov/Votes | F | pass | House roll calls; members' `*.house.gov` pages stay out. |
| worldbank.org | https://data.worldbank.org/about | F | unsure | `T1-INTERGOV`: compiles member countries' statistics; also hosts feature stories. |
| imf.org | https://www.imf.org/en/About | F; disclaimer S | unsure | `T1-INTERGOV`: working papers are the authors' views; also hosts blogs. |
| oecd.org | https://www.oecd.org/en/about.html | F | unsure | `T1-INTERGOV`: a policy forum, not a government. |
| un.org | https://www.un.org/en/about-us · https://news.un.org/en/ | F | unsure | `T1-INTERGOV`: also admits `news.un.org`, a news service. |

### Tier 2 (8): 8 pass

| Domain | Evidence | Read | Verdict | Note |
|---|---|---|---|---|
| apnews.com | https://www.ap.org/about/ · corrections: https://www.ap.org/about/news-values-and-principles/telling-the-story/ | F | pass | A news cooperative whose members are U.S. newspapers and broadcasters. AP Fact Check is also an IFCN Verified Signatory (approved 2026-05-20). apnews.com itself refused automated reading, so whether it carries any opinion product is unverified. |
| reuters.com | https://reutersagency.com/about/ · https://reutersagency.com/about/standards-values/ | F | pass | "World's largest news agency", supplying media organisations; the handbook has a corrections section. IFCN Verified (2025-04-23). **Carries opinion** at `/commentary/breakingviews/` and `/commentary/reuters-open-interest/` (read from its sitemap). Tier 2 has no path exclusions, so these are admitted; see proposal P2-B. |
| afp.com | https://www.afp.com/en/about-us · [editorial standards PDF](https://www.afp.com/sites/default/files/2025-11/EN-Editorial-standards-and-best-practices.pdf) | F | pass | Clients are "the world's media"; standards include corrections and kills. afp.com is a corporate site; the public fact checks are on `factcheck.afp.com` (covered). AFP Fact Check IFCN Verified (2026-09-15). |
| factcheck.org | IFCN live list: FactCheck.org | F | pass | Verified Signatory, approved 2026-05-20. |
| politifact.com | IFCN live list: PolitiFact | F | pass | Verified Signatory, approved 2026-03-13. |
| snopes.com | IFCN live list: Snopes.com | F | pass | Verified Signatory, approved 2025-07-11. |
| fullfact.org | IFCN live list: Full Fact | F | pass | Verified Signatory, approved 2026-08-26. |
| leadstories.com | IFCN live list: Lead Stories | F | pass | Verified Signatory, approved 2026-05-20. |

### Tier 3 (27): 5 pass, 22 unsure, 0 fail

AllSides ratings are a third party's characterisation. They are recorded for the
[balance count](#tier-3-balance-by-lean) only and are not part of any criterion. All were read as
search snippets (S), because allsides.com refused automated reading.

| Domain | Corrections evidence | Separation evidence | Opinion path caught? | Verdict | Note |
|---|---|---|---|---|---|
| npr.org | https://text.npr.org/688414106 (F) | https://text.npr.org/688413430 (F): news journalists "do not deliver commentaries" | **No**: opinion pieces carry `opinion-` as a slug prefix, e.g. `/2026/10/10/nx-s1-5982500/opinion-can-i-keep-the-baseball-i-caught` | unsure | `T3-LEAK`. Meets the criterion as written. AllSides: Lean Left. |
| pbs.org | https://www.pbs.org/standards/blogs/standards-memos/issuing-corrections/ (F) | https://www.pbs.org/newshour/tag/imho (F): labelled essays | **No**: NewsHour essays share `/newshour/show/` with news segments | unsure | `T3-FORMAT`, `T3-LEAK`. News is only `/newshour/` and `/wgbh/frontline/`; the rest of the domain is non-news programming. Lean Left. |
| bbc.com | https://www.bbc.co.uk/helpandfeedback/corrections_clarifications/ (F, BBC-wide, updated 2026-10-08) | https://www.bbc.co.uk/editorialguidelines/guidelines/impartiality (F) | Yes (`viewpoint`; the BBC publishes little opinion) | pass | International news site. Center. |
| bbc.co.uk | Same as bbc.com (F) | Same as bbc.com (F) | Yes | unsure | `T3-FORMAT`: the domain carries all BBC output (iPlayer, Sounds and so on), not only news; the same question as pbs.org. Center. |
| nytimes.com | https://www.nytimes.com/editorial-standards/ethical-journalism.html (F): "It is our policy to correct our errors, large and small, as soon as we become aware of them"; public log at `/section/corrections` (S) | Same handbook (F): written for separate "News and Opinion Departments" | Yes: `/2026/05/16/opinion/…` (3P) | pass | Lean Left. |
| washingtonpost.com | https://www.washingtonpost.com/policies-and-standards/ (S, the Post's own page) | Same page (S): the separation is "solemn and complete" | Yes: `/opinions/…` (S) | pass | Evidence is the publisher's own policy page, read as a snippet. Lean Left. |
| wsj.com | U: needs manual check, https://www.wsj.com/news/types/corrections-amplifications | (S, 2020 editorial-board statement: "separate staffs and editors") | **Partly**: `/opinion/…` is caught; older opinion under `/articles/…` is not (3P) | unsure | `UNREAD`, `T3-LEAK`. Center. |
| usatoday.com | U: needs manual check, https://www.usatoday.com/corrections/ | U: needs manual check, https://cm.usatoday.com/ethical-conduct/ (USA TODAY Network principles) | Yes: `/story/opinion/…` (3P) | unsure | `UNREAD`. Lean Left. |
| axios.com | U: needs manual check, https://www.axios.com/about/ethics | (S) "We will never have an opinion section" | n/a | unsure | `UNREAD`, `T3-CORRECTIONS`. Lean Left. |
| politico.com | U: needs manual check, https://www.politico.com/corrections | U | With `magazine` excluded, yes (3P) | unsure | `UNREAD`. Lean Left. |
| thehill.com | https://support.thehill.com/ (F): covers opinion-column corrections only; needs manual check, https://thehill.com/corrections/ (refused) | `/opinion/` (S) | Yes: `/opinion/…` (S) | unsure | `T3-CORRECTIONS`: no newsroom corrections policy found. Center. |
| bloomberg.com | "Corrections & Clarifications" pages (S); needs manual check, https://www.bloomberg.com/company/what-is-bloomberg-news/ | `/opinion` (S) | Yes: `/opinion/articles/…` (S) | unsure | `UNREAD`. Center. |
| csmonitor.com | A reader correction form exists; a 2024 Trusting News audit (F) says its policies are "not public-facing" | Same audit (F): commentary is labelled | Yes, with `the-home-forum` excluded | unsure | `T3-CORRECTIONS`. Center. |
| propublica.org | https://www.propublica.org/corrections (F): public log Nov 2024 to Sep 2026 | No opinion section (S) | n/a | pass | Investigative non-profit newsroom. Lean Left. |
| c-span.org | `/about/c-span-editorial-guidelines/` (S): "Errors of fact are corrected promptly" | No opinion section | n/a | unsure | `T3-FORMAT`: mostly unedited gavel-to-gavel coverage, closer to a record than to reported news, but not a government body. Center. |
| rollcall.com | None found; `/corrections/` is 404 (F) | https://rollcall.com/section/opinion/ (F) | **No**: opinion articles sit at `/YYYY/MM/DD/slug/` (F) | unsure | `T3-CORRECTIONS`, `T3-LEAK`. Center. |
| cbsnews.com | https://www.cbsnews.com/news/cbs-news-publishing-principles/ (F) | Not stated on that page | **No**: Sunday Morning commentaries are at `/news/…`, unlabelled (F) | unsure | `T3-LEAK`. Lean Left. |
| nbcnews.com | No policy found; a public editor's note exists (F) | `/think/` (S) | Yes (`think` excluded) | unsure | `T3-CORRECTIONS`. Lean Left. |
| abcnews.go.com | No policy found; a 2007 public correction (F) | U | **No**: e.g. `/US/…-opinion/story?id=86331540` (F) | unsure | `T3-CORRECTIONS`, `T3-LEAK`. **abcnews.go.com now 301-redirects to abcnews.com** (see P3-A). Lean Left. |
| theguardian.com | https://www.theguardian.com/theguardian/series/correctionsandclarifications (F, daily column, 2026-10-14) | https://www.theguardian.com/commentisfree (F, labelled "Opinion") | With `commentisfree` excluded, yes | pass | Left (low confidence). |
| foxnews.com | None found: `/corrections` 404; `/about`, `/compliance` (F) | https://www.foxnews.com/opinion (F) | Yes for `/opinion/`; see [cable table](#cable-news-channels) | unsure | `T3-CORRECTIONS`. Right. |
| foxbusiness.com | None found: `/corrections` 404; `/about-us` (F) | `/fox-news-opinion/` (F); `/opinion` lists only video | **No** for 2024 op-eds under news sections (F) | unsure | `T3-CORRECTIONS`, `T3-LEAK`. Lean Right. |
| cnn.com | None found: `/corrections`, `/standards`, `/faq` 404; `/about` (F) | None current: web opinion section closed August 2024 | **No** for "Analysis" pieces (F) | unsure | `T3-CORRECTIONS`, `T3-LEAK`. Lean Left. |
| msnbc.com | As ms.now | As ms.now | As ms.now | unsure | Redirects to ms.now. Counted once with ms.now. |
| ms.now | None found: `/corrections`, `/standards` 404; page sitemap (F) | https://www.ms.now/opinion (F) | Yes for today's output; open-ended show slugs and legacy archives leak (F) | unsure | `T3-CORRECTIONS`, `T3-LEAK`. Left. |
| cnbc.com | U: needs manual check, https://www.cnbc.com/corrections/ (the page exists; its entries load in the browser and are not in the HTML) | https://www.cnbc.com/opinion/ (F) | **No**: op-eds at dated news paths (F) | unsure | `UNREAD`, `T3-LEAK`. Lean Left. |
| newsnationnow.com | None found: `/corrections/`, `/ethics-policy/`, `/editorial-standards/` 404; `/about/` (F) | https://www.newsnationnow.com/opinion/ (F) | **No**: opinion under `/business/your-money/`, `/religion/` (F) | unsure | `T3-CORRECTIONS`, `T3-LEAK`. Center. |

### Moved out in 0.2.0

**None.** No listed domain has read evidence that it fails its criterion. Every shortfall found is
either an ambiguity in the criterion or evidence that could not be read, and those rows are
`unsure` for the owner. The one class that left (`cable_news_channel`) left by the owner's
decision, not by a failed check.

### Totals

| Tier | Domains | pass | unsure | fail |
|---|---|---|---|---|
| 1 | 36 | 19 | 17 | 0 |
| 2 | 8 | 8 | 0 | 0 |
| 3 | 27 | 5 | 22 | 0 |
| **All** | **71** | **32** | **39** | **0** |

### Needs manual check (pages automated reading could not open)

These pages refused every automated reader tried, or load their content only in a browser. Opening
each one in a normal browser settles most of the `UNREAD` rows. Each page needs a corrections
policy, plus the separation statement where the row asks for one.

| Domain | Page to open |
|---|---|
| wsj.com | https://www.wsj.com/news/types/corrections-amplifications |
| usatoday.com | https://www.usatoday.com/corrections/ · https://cm.usatoday.com/ethical-conduct/ |
| politico.com | https://www.politico.com/corrections |
| axios.com | https://www.axios.com/about/ethics |
| bloomberg.com | https://www.bloomberg.com/company/what-is-bloomberg-news/ |
| thehill.com | https://thehill.com/corrections/ |
| cnbc.com | https://www.cnbc.com/corrections/ |
| fbi.gov | https://www.fbi.gov/ (what share is records rather than press) |
| apnews.com | https://apnews.com/ (whether any opinion product exists; does not affect the tier-2 pass) |

---

## Sources seen in real runs that are not on the list

### Wikipedia: not admissible

Wikipedia meets no tier:

- It is not a government record (tier 1).
- It is not a wire or a fact-checker (tier 2).
- It is not reported news (tier 3). Its own policies say it publishes no original research and is
  a tertiary source: [Wikipedia is not a reliable source](https://en.wikipedia.org/wiki/Wikipedia:Wikipedia_is_not_a_reliable_source)
  (citing it is "circular") and the [General disclaimer](https://en.wikipedia.org/wiki/Wikipedia:General_disclaimer).
  Both were fetched.

In allowlist mode it is off-list, which is the intended outcome: **cite the source a Wikipedia
article cites, not the article.** It stays admissible in blocklist mode. Only its mirrors (category
10) and a generated encyclopedia (category 12) are blocked, and this proposes no change to that.

### Yahoo: not admissible as a domain; admit the original publisher instead

`news.yahoo.com` redirects to `yahoo.com/news`, so the only possible entry is `yahoo.com`. That
would admit all of Yahoo (Finance, Sports, Mail) and every syndicated partner. In one sample of the
Yahoo News home page, 22 of the top 25 headlines came from outside publishers. Fetched brand pages
show that the partners include **HuffPost and Newsmax (both blocklist category 4) and Fox News**.
The original publisher is named on the page ("Original article source", "This article originally
appeared on …"), never in the URL, so a domain rule cannot see it. No corrections policy for US
Yahoo News was found, and there is no opinion path.

**Recommendation:** leave `yahoo.com` off. Where a Yahoo page carries a listed publisher's story,
the publisher's own URL is the citation. If Yahoo pages keep surfacing, the remedy is a retrieval
step that resolves a syndicated page to its original source URL. That is a code change, outside
this artifact.

---

## Tier 3 balance by lean

AllSides ratings, read as search snippets, with each outlet counted once (`bbc.com`/`bbc.co.uk`
and `msnbc.com`/`ms.now` count as one each):

| AllSides rating | 0.1.0 tier 3 (19 outlets) | + cable (6 outlets) | 0.2.0 tier 3 (25 outlets) | If the two P3-B passes are added |
|---|---|---|---|---|
| Left | 1 | 1 (MS NOW) | 2 | 2 |
| Lean Left | 11 | 2 (CNN, CNBC) | 13 | 14 (+ LA Times) |
| Center | 7 | 1 (NewsNation) | 8 | 8 |
| Lean Right | 0 | 1 (Fox Business) | 1 | 2 (+ Washington Examiner) |
| Right | 0 | 1 (Fox News) | 1 | 1 |

**This is lopsided, and it is stated here so it is not left to be found.** The 0.1.0 tier 3 had no
outlet rated right of centre. 0.2.0 has two, both from one owner. Among the `pass` rows, all five
are rated Center to Left. The right-of-centre candidates checked so far mostly stall on the same
two points as several listed outlets: no findable corrections policy, or opinion that cannot be
separated by path. The criterion is applied to them exactly as to the listed outlets; see P3-B.

---

## Proposed additions (NOT on the list; for the owner's decision)

Nothing below is in `source-allowlist.json`. Each item is a proposal against a stated criterion,
with the result of the same check the listed domains received.

### P1: tier 1

**P1-A. Record sources that are missing.** All pages below were fetched unless marked otherwise.

| Domain | What it is | Evidence | Check |
|---|---|---|---|
| `jct.gov` | Joint Committee on Taxation: official revenue estimates | https://www.jct.gov/about-us/overview/ | pass |
| `ohss.dhs.gov` | DHS Office of Homeland Security Statistics: immigration tables, yearbook | https://ohss.dhs.gov/ | pass |
| `uscis.gov` | USCIS operations data | https://www.uscis.gov/tools/reports-and-studies/immigration-and-citizenship-data | unsure (`T1-STATEMENTS` not checked) |
| `cbp.gov` | Border encounter statistics, under `/newsroom/` | https://www.cbp.gov/newsroom/stats/southwest-land-border-encounters | unsure (`T1-STATEMENTS`, press-heavy domain) |
| `bjs.ojp.gov` | Bureau of Justice Statistics | https://bjs.ojp.gov/about | pass |
| `cde.ucr.cjis.gov` | FBI Crime Data Explorer (UCR) | https://cde.ucr.cjis.gov/ | pass |
| `sec.gov` | EDGAR filings (a record of what was filed, as with the FEC) | https://www.sec.gov/search-filings | pass |
| `usaspending.gov` | Official federal spending data | https://www.usaspending.gov/about | pass |
| `ecfr.gov` | Electronic Code of Federal Regulations | via federalregister.gov "about" | pass |
| `ncei.noaa.gov` | NOAA climate records | https://www.ncei.noaa.gov/access/monitoring/monthly-report/ | pass |
| `huduser.gov` | HUD's research and data (PD&R) | https://www.huduser.gov/portal/about/pdrabout.html | pass |
| `data.medicaid.gov` | Medicaid and CHIP data | linked from https://www.cms.gov/data-research (not itself fetched) | unsure (`UNREAD`) |
| `fda.gov` | Drug approvals and databases | https://www.fda.gov/drugs/development-approval-process-drugs/drug-approvals-and-databases | unsure (`T1-STATEMENTS` not checked) |

The other gaps the brief named are **already covered**:

- The Congressional Record is on congress.gov and govinfo.gov.
- The FEC (fec.gov) and the CBO (cbo.gov) are already listed.
- CRS reports are on congress.gov.
- Executive orders are on federalregister.gov.
- The Budget of the U.S. Government is on govinfo.gov.
- The Social Security and Medicare trustees reports are on ssa.gov and cms.gov.

Two gaps were checked and are not proposed:

- `fred.stlouisfed.org` aggregates 127 sources, including private ones, so it does not publish its
  own data.
- `defense.gov` now redirects to `war.gov`, a press-led department domain.

**Not listable under the current matching rule.**

- **Senate roll-call votes** are a path on `www.senate.gov`. Listing `senate.gov` would admit every
  senator's own `*.senate.gov` site.
- **OMB's historical tables** are a path on `whitehouse.gov`.

Admitting either needs a path-scoped entry, which the mechanism does not have. That would be a code
change; it is recorded here, not made.

**P1-B. Narrow department domains to their statistical units.** This is an alternative to deciding
the `T1-STATEMENTS` rows one by one. Replace the domain with the subdomain that holds its records:

| Instead of | List | Notes |
|---|---|---|
| `usda.gov` | `nass.usda.gov`, `ers.usda.gov` | Not fetched. |
| `ed.gov` | `nces.ed.gov` | Fetched. |
| `treasury.gov` | `fiscaldata.treasury.gov` | |
| `fbi.gov` | `cde.ucr.cjis.gov` | |
| `justice.gov` | `bjs.ojp.gov` | Loses OLC opinions and court filings. |
| `hhs.gov`, `energy.gov` | nothing | Their agencies' records are on their own domains. |

`cdc.gov` cannot be narrowed this way: NCHS is a path, not a subdomain.

**P1-C. State election authorities, declared per event (tier 4).** These are hosted three ways:

- A path on a shared state portal, e.g. `michigan.gov/sos`. Listing `michigan.gov` would also
  admit a sitting governor's own page there. Michigan's results site, `mvic.sos.state.mi.us`, can be listed on
  its own.
- A subdomain of a shared state domain: `vote.pa.gov`, `elections.wi.gov`.
- A domain of its own: `sos.ga.gov`, `azsos.gov`, `sos.state.tx.us` / `votetexas.gov`.

Many are run by elected Secretaries of State whose own press shares the domain. The recommendation
is to declare the relevant authority's subdomain or own domain for each event, taking it from the
[EAC state directory](https://www.eac.gov/voters/register-and-vote-in-your-state) or
[NASS](https://www.nass.org/can-I-vote). Avoid a shared portal like `michigan.gov`.

### P2: tier 2

- **P2-A. `wisconsinwatch.org`**: an IFCN Verified Signatory on the live list; its record covers
  the whole domain. Pass on the criterion as written.
- **Not proposed:**
  - **The Dispatch** (`thedispatch.com`) and **The Washington Post Fact Checker** are labelled
    "Verified" on the live list, but IFCN's own expiry formula puts their badges at 2026-07-29 and
    2026-08-23, both past, and neither shows as In Renewal. Whether "verified" means the label or
    an unexpired badge is the owner's call. The Post is already in tier 3. Listing
    `thedispatch.com` in tier 2 would also admit its commentary, because tier 2 has no path rule.
  - **USA Today, Check Your Fact, Logically Facts and Science Feedback** are Expired Signatories.
    Gigafact is not on the list.
- **P2-B. Path exclusions for wires.** Reuters publishes commentary at
  `/commentary/breakingviews/` and `/commentary/reuters-open-interest/`. To apply the owner's
  "opinion excluded" decision to wires as well, give tier 2 the tier-3 opinion segments. That
  would catch `commentary` on reuters.com. It is a change to the tier-2 criterion, so it is
  proposed, not made.

### P3: tier 3

- **P3-A. `abcnews.com`**: `abcnews.go.com` now 301-redirects there (fetched). It is the same
  outlet, so it carries the same `unsure` (`T3-CORRECTIONS`, `T3-LEAK`).
- **P3-B. Candidates checked against the tier-3 criterion, from either lean:**

| Domain | Corrections | Separation | Opinion path | AllSides | Check |
|---|---|---|---|---|---|
| `washingtonexaminer.com` | https://www.washingtonexaminer.com/policies-and-standards/ (F) | Same page (F): news and opinion "remain separate and are labeled clearly" | `/section/opinion/`, `/op-eds/`, `/section/think-tanks/`; `/restoring-america/` is under its Commentary menu but unlabelled | Lean Right | **pass** (with `op-eds`, `think-tanks`; decide `restoring-america`) |
| `latimes.com` | https://www.latimes.com/about/for-the-record/ (F, entries to 2026-10-14) | [Ethics guidelines](https://www.latimes.com/local/readers-rep/la-rr-la-times-updates-newsroom-ethics-guidelines-20140618-story.html) (F) | `/opinion/`; signed "Voices" columns also appear in other sections | Lean Left | **pass** |
| `washingtontimes.com` | https://www.washingtontimes.com/corrections/2024/ (S) | Labelled "OPINION" (S) | **No**: editorials at `/news/YYYY/mon/DD/…` | Lean Right | unsure (`UNREAD`, `T3-LEAK`) |
| `nypost.com` | https://nypost.com/editorial-standards/ (F): requests by phone, no public log | Same page (F): opinion "clearly" differentiated | `/opinion/` | Right | unsure (`T3-CORRECTIONS`: corrects on request, no published log found) |
| `thedispatch.com` | https://thedispatch.com/article/the-dispatch-fact-check-policies-and-procedures/ (F) and a monthly public log (S) | None stated | **No**: all under `/article/` | Lean Right | unsure (`T3-LEAK`) |
| `deseret.com` | None found (F, about page) | `/opinion/` | Yes | Center | unsure (`T3-CORRECTIONS`) |
| `semafor.com` | None found (F) | Separated inside each article (F) | **No** | Lean Left | unsure (`T3-CORRECTIONS`, `T3-LEAK`) |
| `freebeacon.com` | None found: `/corrections/`, `/editorial-standards/` 404 (F) | None found | `/columns/`, `/arts-culture-opinion/` | Right | unsure (`T3-CORRECTIONS`). Seen in a real run. |
| `reason.com` | https://reason.com/corrections/ (F) | None stated; reporting and commentary share paths | **No** | Center | unsure (`T3-LEAK`) |
| `thefp.com` | None found (F, FAQ) | None stated | **No**: all under `/p/` | Lean Right | unsure (`T3-CORRECTIONS`, `T3-LEAK`) |
| `realclearpolitics.com` | Claimed on its About page (S) | Claimed (S) | **No** | Lean Right (own articles) | **fail**: its primary output is aggregation and commentary, not reported news. |

If the owner admits outlets with `T3-LEAK` or `T3-CORRECTIONS` among the listed ones, the same
answer admits the matching candidates here, of either lean.

---

## How allowlist mode works

- **Admission = on the allowlist (any tier) and not on the blocklist.** The blocklist always wins.
- **Enforced in code at the end, always.** Whatever the search provider returns, every result goes
  through the same check before it can reach a lens or a receipt. Subdomain matching is exact at the
  label boundary: `bls.gov` matches `www.bls.gov` and `data.bls.gov`, not `notbls.gov` and not
  `bls.gov.evil.example`.
- **Native web search** is sent `allowed_domains` (the list plus the event's declared domains) and
  *not* `blocked_domains`: the tool takes one or the other, and the blocklist is applied in code. If
  the list is longer than a cautious 100 domains (the API's real limit is **unverified**), the call
  goes out unscoped and relies on the post-filter. 0.2.0 lists 71 domains. Adopting every proposal
  above would add about 20, leaving few for an event's declared domains.
- **Serper** is not scoped by `site:` terms (dozens of domains do not fit a query; several scoped
  queries multiply latency and spend). It asks for more results (20) and filters after.
- **The tier travels with the source** (`tier` on each source of a `verdict`), and receipts are
  ordered primary record, then wire or fact-checker, then news, then declared.
- **Coverage is visible.** Per claim, results thrown away only for being off-list are counted; the
  per-minute console line prints the total; a claim that ends with nothing usable *only because of
  the list* is `claim.unrated` with reason `off_allowlist`.
- **Fact-checks** found by the known-claim matcher go through the same check.

---

## Known asymmetries — read this before citing the list

1. **Tier 3 leans left by a third party's measure** (see the balance table). Two of 25 outlets are
   rated right of centre, both owned by Fox, and none of the five `pass` rows is.
2. **A list of national, English-language, mostly US outlets** cannot represent a local race.
   Tier 4 exists because of this, and it puts an editorial decision (which local paper) in the
   operator's hands, per event.
3. **Path rules leak, and not evenly.** An outlet that files opinion under its own path is
   filtered cleanly. One that files it beside news is not. The leak is listed for each outlet
   where it was found.
4. **The broadcast networks got a lighter pass than the cable channels.** The cable sites' video,
   show and transcript sections are excluded. The same kind of sections on `cbsnews.com`,
   `nbcnews.com` and `abcnews.go.com` (e.g. `/video/`, show pages, Sunday-show transcripts) were
   not mapped in 0.2.0 and are admitted. They should get the same treatment before approval.
5. **Tier 1 is not neutral about wording.** A government table is a record; an agency's
   characterisation of it is not. Listing by domain cannot tell them apart (`T1-STATEMENTS`).
6. **Much of the evidence was hard to read.** Several major publishers refuse automated readers,
   so their rows rest on snippets or are `UNREAD`. A person opening the evidence URLs in a browser
   can settle most of those rows quickly.
7. **Allowlist mode will leave more claims unrated.** That is the point of the trade, and why the
   cost is counted. A claim with only off-list evidence is not rated on weaker evidence.

---

## Amendment process

1. A change is proposed against a specific tier's criterion, with the reasoning recorded, and
   states the evidence the entry meets it.
2. Every change is dated in the changelog below and increments the version.
3. Removals are held to the same standard as additions.
4. The list is versioned with the pipeline. `session.created` records the blocklist version, the
   allowlist version and status, the mode, and the event's declared domains.
5. `status` moves from `DRAFT` to `APPROVED` only by the owner, in the JSON, in its own commit.
6. **The release that makes this list the default removes blocklist category 11
   (`cable_news_channel`) in the same release**, and not before (see
   [Coupled to blocklist 1.2.0](#cable-news-channels)).

---

## Changelog

| Version | Date | Change |
|---|---|---|
| 0.2.0 | 2026-10-14 | DRAFT, for line-by-line approval. Records the owner's decisions: all three tiers are approved sources, and cable news is admitted for its reporting with opinion excluded. Withdrew the `cable_news_channel` class exclusion. Added `foxnews.com`, `foxbusiness.com`, `cnn.com`, `msnbc.com`, `ms.now`, `cnbc.com` and `newsnationnow.com` to tier 3, each with per-domain opinion, show, video and transcript path exclusions found from its own URL structure (sitemaps). Added per-domain exclusions `commentisfree` (theguardian.com), `magazine` (politico.com) and `the-home-forum` (csmonitor.com). Verified every domain against its tier's criterion (tier 2 against the live IFCN list): 32 pass, 39 unsure, 0 fail, so no domain was moved out. Added a verification table, the Wikipedia and Yahoo findings, a tier-3 lean count, and separately marked proposals (P1–P3), none of which is on the list. Domains 64 → 71 (36 / 8 / 27). |
| 0.1.0 | 2026-10-13 | DRAFT seed. Mechanism and structure only: 64 domains (36 in tier 1, 8 in tier 2, 20 in tier 3), one class exclusion (cable news channels), opinion path exclusions on tier 3. Nothing approved; no entry individually verified. |
