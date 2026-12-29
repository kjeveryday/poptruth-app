// ── Keeping the chat claim index in step with what viewers have actually seen ──
//
// Chat must never reveal a card's sources before the audience has seen the card. The
// audience is `--delay` seconds behind the analysis, so the policy engine's `decision`
// (or its `onAir`) is far too early a signal: it fires ~25 s before the card appears. The
// signal that a card is actually in front of viewers is the overlay composer emitting the
// `card` message, which it does only when the delayed audience reaches the claim (and not
// at all for a card withheld under a slate). The index is fed from that and nothing else.
//
//   card (verdict)      -> register: from now `!sources N` answers
//   card (correction)   -> update: the correction's sources replace the originals
//   retract / kill      -> remove: a pulled or killed card stops being answerable
//
// Non-goals: no chat I/O (chat.ts), no numbering (core/card-number.ts), no decisions.

import type { Unsubscribe } from '../core/bus.ts';
import type { RetractInstruction } from '../producer/types.ts';
import type { ServerMessage } from '../overlay/types.ts';
import type { AiredClaimIndex } from './types.ts';

export interface ClaimIndexFeed {
  composer: { onMessage(fn: (msg: ServerMessage) => void): Unsubscribe };
  policy: { onRetract(fn: (instruction: RetractInstruction) => void): Unsubscribe };
  index: AiredClaimIndex;
}

export function attachClaimIndex(feed: ClaimIndexFeed): Unsubscribe {
  const offMessages = feed.composer.onMessage((msg) => {
    if (msg.type !== 'card') return;
    const card = msg.card;
    if (card.kind === 'verdict') feed.index.register(card.id, card.payload.sources);
    else if (card.kind === 'correction') feed.index.update(card.target_id, card.sources, card.to_verdict);
  });
  const offRetract = feed.policy.onRetract((instruction) => feed.index.remove(instruction.target_id));
  return () => {
    offMessages();
    offRetract();
  };
}
