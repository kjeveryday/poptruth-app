// ── Review queue: what a real run's retrieval returned, domain by domain ──────
//
// The owner amends the source lists from evidence, not from memory: for one recorded run,
// every domain the retrievers returned, how often, what the policy in force did with it and
// why, whether it ended up as a receipt, and what each policy mode would do with it under the
// lists as they are NOW. Each row is where the add / remove / move flow starts.
//
// Two kinds of column, kept apart on purpose:
//   - RECORDED: what happened in that run, under the policy in force then (`retrieval.returned`
//     outcomes, `verdict` sources and their marks). Never recomputed.
//   - NOW: the current files applied to the same URLs (blocklist mode, allowlist mode, the
//     interested-source class rule). This is the "what would change" view.
//
// A record made before `retrieval.returned` existed (every run up to the sixth) has only the
// sources that reached a verdict; the queue says so rather than implying nothing was rejected.

import type { Envelope, RetrievalOutcome, SessionCreatedPayload, SourceRef } from '../core/envelope.ts';
import { SourcePolicy, type SourceAllowlist } from '../verdict/allowlist.ts';
import { extractHostname } from '../verdict/blocklist.ts';
import { SourceScreen } from '../verdict/independence.ts';
import type { SourceBlocklist } from '../verdict/types.ts';

export interface ModeOutcome {
  /** URLs of this domain seen in the run that the mode admits. */
  admitted: number;
  total: number;
  /** Why the rest are rejected: "blocklist: advocacy", "off the allowlist". */
  rejected: string[];
  /** Allowlist mode: the best tier that admits it. */
  tier?: number;
}

export interface ReviewRow {
  domain: string;
  /** One URL from the run, for looking at what the domain actually served. */
  sample_url: string;
  // ── Recorded ──
  returned: number;
  outcomes: Record<RetrievalOutcome, number>;
  /** Why it was rejected at the time: "blocklist: cable_news_channel", "live block", "off the allowlist". */
  rejected_why: string[];
  /** Appearances among aired-or-not `verdict` sources. */
  on_verdicts: number;
  /** Sources that carried a verified quote (the receipt). */
  receipts: number;
  marked_interested: number;
  marked_self_reported: number;
  /** The operator blocked it live during this run. */
  live_blocked: boolean;
  // ── Now, under the current files ──
  blocklist_category: string | null;
  allowlist_tier: number | null;
  excluded_class: string | null;
  /** The class rule, a participant's own site, or declared for this run: marked, never a receipt. */
  interested_now: boolean;
  blocklist_mode: ModeOutcome;
  allowlist_mode: ModeOutcome;
}

export interface ReviewQueue {
  session_id: string;
  title: string;
  /** The policy recorded in session.created. */
  recorded_policy: { blocklist_version: string | null; mode: string; allowlist_version: string | null };
  /** False for a record made before `retrieval.returned` existed: only verdict sources are known. */
  has_retrieval_log: boolean;
  retrievals: number;
  rows: ReviewRow[];
}

export interface CurrentLists {
  blocklist: SourceBlocklist;
  allowlist: SourceAllowlist;
}

interface Acc {
  urls: Set<string>;
  row: ReviewRow;
}

function emptyRow(domain: string, url: string): ReviewRow {
  return {
    domain,
    sample_url: url,
    returned: 0,
    outcomes: { kept: 0, not_kept: 0, blocked: 0, off_list: 0 },
    rejected_why: [],
    on_verdicts: 0,
    receipts: 0,
    marked_interested: 0,
    marked_self_reported: 0,
    live_blocked: false,
    blocklist_category: null,
    allowlist_tier: null,
    excluded_class: null,
    interested_now: false,
    blocklist_mode: { admitted: 0, total: 0, rejected: [] },
    allowlist_mode: { admitted: 0, total: 0, rejected: [] },
  };
}

function addOnce(list: string[], item: string): void {
  if (!list.includes(item)) list.push(item);
}

export function buildReviewQueue(events: readonly Envelope[], current: CurrentLists): ReviewQueue {
  const rows = new Map<string, Acc>();
  const acc = (url: string, domain?: string): Acc | null => {
    const host = domain ?? extractHostname(url);
    if (host === null) return null;
    let a = rows.get(host);
    if (!a) {
      a = { urls: new Set(), row: emptyRow(host, url) };
      rows.set(host, a);
    }
    a.urls.add(url);
    return a;
  };

  let title = '';
  let sessionId = events[0]?.session_id ?? '';
  let recorded: ReviewQueue['recorded_policy'] = { blocklist_version: null, mode: 'blocklist', allowlist_version: null };
  let roster: SessionCreatedPayload['roster'] = [];
  let declaredInterested: string[] = [];
  let declaredAllowed: string[] = [];
  let retrievals = 0;
  const liveBlocked: string[] = [];

  for (const e of events) {
    switch (e.type) {
      case 'session.created': {
        const p = (e as Envelope<'session.created'>).payload;
        sessionId = e.session_id;
        title = p.title;
        roster = p.roster;
        recorded = {
          blocklist_version: p.blocklist_version ?? null,
          mode: p.source_policy?.mode ?? 'blocklist',
          allowlist_version: p.source_policy?.allowlist_version ?? null,
        };
        declaredInterested = p.source_policy?.interested_domains ?? [];
        declaredAllowed = p.source_policy?.allowed_domains ?? [];
        break;
      }
      case 'retrieval.returned': {
        retrievals++;
        for (const r of (e as Envelope<'retrieval.returned'>).payload.results) {
          const a = acc(r.url, r.domain);
          if (!a) continue;
          a.row.returned++;
          a.row.outcomes[r.outcome]++;
          if (r.outcome === 'blocked') addOnce(a.row.rejected_why, r.category ? `blocklist: ${r.category}` : r.live_block ? 'live block' : 'blocklist');
          if (r.outcome === 'off_list') addOnce(a.row.rejected_why, 'off the allowlist');
        }
        break;
      }
      case 'verdict': {
        for (const s of (e as Envelope<'verdict'>).payload.sources as SourceRef[]) {
          const a = acc(s.url);
          if (!a) continue;
          a.row.on_verdicts++;
          if (s.quote) a.row.receipts++;
          if (s.interested) {
            a.row.marked_interested++;
            addOnce(a.row.rejected_why, 'interested source');
          }
          if (s.self_reported) {
            a.row.marked_self_reported++;
            addOnce(a.row.rejected_why, 'self-reported');
          }
        }
        break;
      }
      case 'producer.source_blocked':
        liveBlocked.push((e as Envelope<'producer.source_blocked'>).payload.domain);
        break;
      default:
        break;
    }
  }

  // ── Now: the current files over the same URLs ──
  const blocklistMode = new SourcePolicy(current.blocklist);
  const allowlistMode = new SourcePolicy(current.blocklist, current.allowlist, declaredAllowed);
  const screen = new SourceScreen({
    roster,
    rules: current.blocklist.interestedClass,
    interestedDomains: declaredInterested,
  });

  for (const { urls, row } of rows.values()) {
    const probe = `https://${row.domain}/`;
    row.blocklist_category = current.blocklist.categoryOf(probe);
    const tiers = current.allowlist.entries.filter((en) => row.domain === en.domain || row.domain.endsWith(`.${en.domain}`));
    row.allowlist_tier = tiers.length > 0 ? Math.min(...tiers.map((t) => t.tier)) : null;
    row.excluded_class =
      current.allowlist.excludedClasses.find((c) => c.domains.some((d) => row.domain === d || row.domain.endsWith(`.${d}`)))?.class ?? null;
    row.live_blocked = liveBlocked.some((d) => row.domain === d || row.domain.endsWith(`.${d}`));
    row.interested_now = screen.screen({ claim: '', speaker_roster_id: null }, [{ url: probe, publisher: row.domain }]).sources[0]?.interested === true;

    for (const url of urls) {
      for (const [mode, out] of [
        [blocklistMode, row.blocklist_mode],
        [allowlistMode, row.allowlist_mode],
      ] as const) {
        out.total++;
        const a = mode.admit(url);
        if (a.admitted) {
          out.admitted++;
          if (a.tier !== undefined && (out.tier === undefined || a.tier < out.tier)) out.tier = a.tier;
        } else {
          addOnce(out.rejected, a.reason === 'blocked' ? `blocklist: ${current.blocklist.categoryOf(url) ?? '?'}` : 'off the allowlist');
        }
      }
    }
  }

  const sorted = [...rows.values()]
    .map((a) => a.row)
    .sort((x, y) => y.returned - x.returned || y.on_verdicts - x.on_verdicts || x.domain.localeCompare(y.domain));

  return {
    session_id: sessionId,
    title,
    recorded_policy: recorded,
    has_retrieval_log: retrievals > 0,
    retrievals,
    rows: sorted,
  };
}
