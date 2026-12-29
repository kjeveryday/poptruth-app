// ── Unrated claims — building the `claim.unrated` payload ─────────────────────
//
// A claim the fast pass extracted that never produced a `verdict`. The only
// place that knows a claim has ended unrated is track.ts (dedup, retrieval,
// panel), so this file is just the payload builder those call sites share —
// one line each, no reason strings invented per call site.
//
// docs/event-vocabulary.md `claim.unrated` is the contract.

import type { ClaimUnratedPayload, ClaimUnratedReason } from '../core/envelope.ts';
import type { CandidateClaim, PanelResult } from './types.ts';

export function unratedPayload(claim: CandidateClaim, reason: ClaimUnratedReason): ClaimUnratedPayload {
  return {
    claim: claim.claim,
    speaker_roster_id: claim.speaker_roster_id,
    source_utterance_ids: claim.source_utterance_ids,
    reason,
  };
}

/**
 * The reason for a panel drop. A panel that converged on UNVERIFIABLE after
 * retrieval came back empty is reported as `no_evidence` — "nobody could find a
 * source" reads differently from "sources existed and did not settle it".
 */
export function panelDropReason(
  dropReason: PanelResult['drop_reason'],
  retrievalEmpty: boolean,
): ClaimUnratedReason {
  if (dropReason === 'unverifiable') return retrievalEmpty ? 'no_evidence' : 'unverifiable';
  return dropReason ?? 'no_convergence';
}
