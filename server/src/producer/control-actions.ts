// ── Operator page — actions ───────────────────────────────────────────────────
//
// Every button on the control page lands on one function here. None of them is in the
// live path and none of them is waited on by it: each is a synchronous call into a seam
// that already existed (the console's attributed veto/kill/revive, the composer's pin,
// the pipeline's speaker reassignment, a bus emit). This file adds validation and an
// undo slot, and nothing else — CLAUDE.md non-negotiable 2 is why it must not grow a
// queue, a confirmation step, or a "pending" state.
//
// Two rules shape the UX contract:
//
//   - PULLING IS INSTANT AND FINAL. No confirmation, no undo: producer-controls.md rule
//     13 says a veto cannot be undone, and an undo window on a pull would be exactly
//     the kind of hesitation the control exists to remove. The optional reason comes
//     after, as a separate call (`setReason`).
//   - PIN AND KILL ARE UNDOABLE, ONE STEP. They are the two actions a distracted person
//     can hit by mistake while talking. A kill's undo revives the tracks it took down
//     but cannot bring back cards it already cleared — the page says so.

import {
  DISPLAYABLE_VERDICTS,
  TRACKS,
  VETO_REASON_CODES,
  type SourceRef,
  type Track,
  type Verdict,
  type VetoReasonCode,
} from '../core/envelope.ts';
import type { SessionBus } from '../core/bus.ts';
import type { AssignScope } from '../feed/pipeline.ts';
import type { OperatorConsole } from './console.ts';
import { isScene, type SceneControl } from './scene.ts';
import type { ControlItem, ControlState, OverlayView, SpeakerView } from './control-state.ts';

/** The single operator this process has. Attribution needs a name; there is one person. */
export const OPERATOR_ID = 'operator';

/** How long after a pin/kill the page offers Undo. */
export const UNDO_WINDOW_MS = 15_000;

const EXPLANATION_MAX_CHARS = 300;
const SOURCES_MAX = 5;

export interface ActionResult {
  ok: boolean;
  /** HTTP status the transport should use. */
  status: number;
  /** One line the page shows verbatim. */
  message: string;
}

const ok = (message: string): ActionResult => ({ ok: true, status: 200, message });
const fail = (status: number, message: string): ActionResult => ({ ok: false, status, message });

export interface SourcePolicy {
  version: string;
  blocks(url: string): boolean;
}

export interface ControlActionsDeps {
  console: OperatorConsole;
  overlay: OverlayView;
  speakers: SpeakerView;
  state: ControlState;
  bus: Pick<SessionBus, 'emit' | 'clock' | 'sessionId'>;
  /**
   * The same blocklist the verdict track filters with (CLAUDE.md non-negotiable 3). A
   * correction is the one place a human types a source onto the broadcast, and a
   * blocked domain must not get there by that door.
   */
  sourcePolicy?: SourcePolicy;
  /**
   * Closes the "speaker labels may be stale" alert WITHOUT touching a binding: the composition
   * root emits the matching `source.restored`. Returns false when no alert was open. Absent in
   * a process that has no feed to ask (the action then answers that it cannot).
   */
  confirmSpeakerLabels?: () => boolean;
  /** Puts a brand slate over the stream. Absent: scene changes are refused. */
  scene?: SceneControl;
  now?: () => number;
}

export interface CorrectionInput {
  target_id: string;
  to_verdict: string;
  explanation: string;
  sources: readonly string[];
}

export interface UndoInfo {
  label: string;
  expires_in_ms: number;
}

export interface ControlActions {
  veto(id: string, reason?: string | null): ActionResult;
  setReason(id: string, reason: string): ActionResult;
  pullNewest(): ActionResult;
  pullAll(): ActionResult;
  pin(id: string): ActionResult;
  unpin(id: string): ActionResult;
  pinNewest(): ActionResult;
  correct(input: CorrectionInput): ActionResult;
  killTrack(track: string): ActionResult;
  reviveTrack(track: string): ActionResult;
  killAll(): ActionResult;
  reviveAll(): ActionResult;
  /**
   * The producer's assignment. To the person the voice is already bound to, it CONFIRMS the
   * name (it was only a guess from speaking order); to anyone else it moves the voice. `scope`:
   * `stretch` (the voice's current stretch, which relabels the cards already drawn from it) or
   * `now` (only what it says from here). Never blocks or delays anything airing.
   */
  reassignSpeaker(diarizationId: number, rosterId: string | null, scope?: AssignScope): ActionResult;
  swapSpeakers(a: number, b: number): ActionResult;
  /** Takes up a "voice N may be X" proposal. An ordinary operator reassignment (a swap if X is held). */
  acceptSpeakerSuggestion(id: string): ActionResult;
  dismissSpeakerSuggestion(id: string): ActionResult;
  confirmSpeakerLabels(): ActionResult;
  setScene(scene: string): ActionResult;
  undo(): ActionResult;
  undoInfo(): UndoInfo | null;
}

function isTrack(t: string): t is Track {
  return (TRACKS as readonly string[]).includes(t);
}

function isReason(r: string): r is VetoReasonCode {
  return (VETO_REASON_CODES as readonly string[]).includes(r);
}

function secondsText(ms: number | null): string {
  return `${Math.max(1, Math.ceil((ms ?? 0) / 1000))} s`;
}

function shortText(item: ControlItem): string {
  const t = item.text.length > 60 ? `${item.text.slice(0, 59)}…` : item.text;
  return `“${t}”`;
}

export function createControlActions(deps: ControlActionsDeps): ControlActions {
  const { console: c, overlay, speakers, state, bus } = deps;
  const nowMs = deps.now ?? Date.now;

  // ── Undo: one slot, the most recent undoable action ──────────────────────

  let undoSlot: { label: string; expiresAt: number; run: () => void } | null = null;

  function offerUndo(label: string, run: () => void): void {
    undoSlot = { label, expiresAt: nowMs() + UNDO_WINDOW_MS, run };
  }

  function undoInfo(): UndoInfo | null {
    if (!undoSlot) return null;
    const left = undoSlot.expiresAt - nowMs();
    if (left <= 0) {
      undoSlot = null;
      return null;
    }
    return { label: undoSlot.label, expires_in_ms: left };
  }

  function undo(): ActionResult {
    const info = undoInfo();
    if (!info || !undoSlot) return fail(409, 'Nothing to undo.');
    const slot = undoSlot;
    undoSlot = null;
    slot.run();
    c.note(OPERATOR_ID, 'undo', slot.label);
    return ok(`Undone: ${slot.label}.`);
  }

  // ── Pulling ───────────────────────────────────────────────────────────────

  function veto(id: string, reason: string | null = null): ActionResult {
    if (reason !== null && !isReason(reason)) return fail(400, `Unknown reason code: ${reason}`);
    // Looked up first only to word the reply; the veto itself never depends on it.
    const stage = state.find(id)?.stage;
    const accepted = c.veto(OPERATOR_ID, id, reason);
    if (!accepted) return fail(409, 'Nothing to pull — already pulled, killed, or unknown.');
    return ok(
      stage === 'held'
        ? 'Pulled — it never aired.'
        : stage === 'queued'
          ? 'Pulled before the audience saw it.'
          : 'Pulled.',
    );
  }

  function setReason(id: string, reason: string): ActionResult {
    if (!isReason(reason)) return fail(400, `Unknown reason code: ${reason}`);
    // Only for something already pulled. The engine would treat a veto of a live item
    // as a pull, and a reason chip must never be a second way to pull by accident.
    if (!state.snapshot().pulled.some((p) => p.id === id)) {
      return fail(409, 'That item has not been pulled.');
    }
    return c.veto(OPERATOR_ID, id, reason)
      ? ok(`Reason recorded: ${reason.replaceAll('_', ' ')}.`)
      : fail(409, 'Too late to add a reason (the 60 second window has passed).');
  }

  /** The hold, then the queue, then the screen — see control-state.ts, "what newest means". */
  function pullNewest(): ActionResult {
    const first = state.pullable()[0];
    if (!first) return fail(409, 'Nothing on screen, queued or in the hold.');
    const result = veto(first.id);
    if (!result.ok) return result;
    return ok(
      first.stage === 'queued'
        ? `Pulled ${shortText(first)} — it was queued, so the audience never saw it.`
        : `Pulled ${shortText(first)}.`,
    );
  }

  function pullAll(): ActionResult {
    const targets = state.pullable();
    if (targets.length === 0) return fail(409, 'Nothing on screen, queued or in the hold.');
    let pulled = 0;
    for (const t of targets) if (c.veto(OPERATOR_ID, t.id, null)) pulled++;
    return ok(`Pulled ${pulled} item${pulled === 1 ? '' : 's'}.`);
  }

  // ── Pinning ───────────────────────────────────────────────────────────────

  function pin(id: string): ActionResult {
    const item = state.find(id);
    // A queued card has not reached the audience, so there is nothing on screen to keep up.
    // Refused rather than remembered: a pin that fires later, on a card the operator may by
    // then have forgotten about, is a surprise on air. Pull it, or pin it when it is up.
    if (item?.stage === 'queued') {
      return fail(409, `Not on screen yet — it airs in ${secondsText(item.airs_in_ms)}. Pin it once it is up, or pull it.`);
    }
    if (item?.stage === 'held') {
      return fail(409, 'Still in the hold — it has not aired, so there is nothing to pin.');
    }
    if (!item || item.stage !== 'on_screen') {
      return fail(409, 'That card is not on screen any more, so there is nothing to pin.');
    }
    if (!overlay.pin(id)) return fail(409, 'That card is not pinnable.');
    c.note(OPERATOR_ID, 'pin', id);
    offerUndo(`pinned ${shortText(item)}`, () => void overlay.unpin(id));
    return ok(`Pinned ${shortText(item)}.`);
  }

  function unpin(id: string): ActionResult {
    if (!overlay.unpin(id)) return fail(409, 'That card is not pinned.');
    c.note(OPERATOR_ID, 'unpin', id);
    return ok('Unpinned. It will leave in a few seconds.');
  }

  function pinNewest(): ActionResult {
    const newest = state.items().find((i) => i.stage === 'on_screen');
    if (!newest) {
      const next = state.items().filter((i) => i.stage === 'queued').sort((a, b) => (a.airs_in_ms ?? 0) - (b.airs_in_ms ?? 0))[0];
      return fail(
        409,
        next ? `Nothing on screen to pin yet — the next card airs in ${secondsText(next.airs_in_ms)}.` : 'Nothing on screen to pin.',
      );
    }
    return newest.pinned ? unpin(newest.id) : pin(newest.id);
  }

  // ── Correction ────────────────────────────────────────────────────────────

  function sourceRefFor(raw: string): SourceRef | string {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return `Not a valid URL: ${raw}`;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return `Source must be an http(s) link: ${raw}`;
    }
    if (deps.sourcePolicy?.blocks(url.href)) {
      return `${url.hostname} is on the source blocklist (v${deps.sourcePolicy.version}) and cannot be cited.`;
    }
    return { url: url.href, publisher: url.hostname.replace(/^www\./i, '') };
  }

  function correct(input: CorrectionInput): ActionResult {
    const item = state.find(input.target_id);
    if (!item || item.track !== 'verdict') return fail(404, 'That verdict is not in the aired list.');
    if (item.stage === 'queued') {
      return fail(409, `The audience has not seen that verdict yet (it airs in ${secondsText(item.airs_in_ms)}). Pull it instead.`);
    }
    if (!item.correctable) return fail(409, 'That verdict has not aired, so there is nothing to correct.');
    if (item.verdict === null) return fail(409, 'That item has no verdict.');

    const toVerdict = DISPLAYABLE_VERDICTS.find((v) => v === input.to_verdict);
    if (toVerdict === undefined) {
      return fail(400, `Corrected verdict must be one of ${DISPLAYABLE_VERDICTS.join(', ')}.`);
    }
    if (toVerdict === item.verdict) return fail(400, `It already reads ${item.verdict}.`);

    const explanation = input.explanation.replace(/\s+/g, ' ').trim();
    if (explanation === '') return fail(400, 'Add a one-line explanation.');
    if (explanation.length > EXPLANATION_MAX_CHARS) {
      return fail(400, `Keep the explanation to ${EXPLANATION_MAX_CHARS} characters.`);
    }

    const raw = [...new Set(input.sources.map((s) => s.trim()).filter((s) => s !== ''))];
    if (raw.length === 0) return fail(400, 'A correction needs at least one source link.');
    if (raw.length > SOURCES_MAX) return fail(400, `At most ${SOURCES_MAX} sources.`);
    const sources: SourceRef[] = [];
    for (const r of raw) {
      const ref = sourceRefFor(r);
      if (typeof ref === 'string') return fail(400, ref);
      sources.push(ref);
    }

    // The existing durable event; the composer turns it into the Correction card and the
    // record folds it into the scoreboard. Nothing is gated here — an operator
    // correction is an affirmative restatement, not a claim for the engine to score.
    const from: Verdict = item.verdict;
    try {
      bus.emit('verdict.corrected', {
        target_id: item.id,
        from_verdict: from,
        to_verdict: toVerdict,
        explanation,
        sources,
        corrected_by: 'producer',
        operator_id: OPERATOR_ID,
        corrected_at_media_ts: bus.clock.now(),
        original_media_ts: item.media_ts,
      });
    } catch (error) {
      return fail(500, `Could not record the correction: ${String(error)}`);
    }
    c.note(OPERATOR_ID, 'correctVerdict', `${item.id} ${from} -> ${toVerdict}`);
    return ok(`Correction sent: ${from} → ${toVerdict}.`);
  }

  // ── Kill / revive ─────────────────────────────────────────────────────────

  function killedNow(): Set<Track> {
    return new Set(c.snapshot().killed_tracks);
  }

  function killTrack(track: string): ActionResult {
    if (!isTrack(track)) return fail(400, `Unknown track: ${track}`);
    const wasKilled = killedNow().has(track);
    c.killTrack(OPERATOR_ID, track);
    if (!wasKilled) offerUndo(`killed ${track}`, () => c.reviveTrack(OPERATOR_ID, track));
    return ok(`Killed ${track}.`);
  }

  function reviveTrack(track: string): ActionResult {
    if (!isTrack(track)) return fail(400, `Unknown track: ${track}`);
    c.reviveTrack(OPERATOR_ID, track);
    return ok(`Revived ${track}.`);
  }

  function killAll(): ActionResult {
    const before = killedNow();
    const tookDown = TRACKS.filter((t) => !before.has(t));
    c.killAll(OPERATOR_ID);
    if (tookDown.length > 0) {
      offerUndo('killed everything', () => {
        for (const t of tookDown) c.reviveTrack(OPERATOR_ID, t);
      });
    }
    return ok('Killed every track. Nothing new will air until revived.');
  }

  function reviveAll(): ActionResult {
    c.reviveAll(OPERATOR_ID);
    return ok('Revived every track.');
  }

  // ── Speakers ──────────────────────────────────────────────────────────────

  function reassign(diarizationId: number, rosterId: string | null, scope?: AssignScope): void {
    // The console's session proxy is the existing seam; in this process it lands on
    // TranscriptionPipeline.reassignSpeaker, which asks the binder and emits
    // `speaker.reassigned` for each change it reports (`speaker.confirmed` for a confirmation).
    c.session.reassignSpeaker(bus.sessionId, diarizationId, rosterId, scope);
  }

  function nameOf(rosterId: string | null): string {
    if (rosterId === null) return 'nobody';
    return speakers.roster().find((r) => r.id === rosterId)?.name ?? rosterId;
  }

  function reassignSpeaker(diarizationId: number, rosterId: string | null, scope?: AssignScope): ActionResult {
    const voice = speakers.bindings().find((b) => b.diarization_id === diarizationId);
    if (!voice) return fail(404, `No voice ${diarizationId} has been heard.`);
    if (rosterId !== null && !speakers.roster().some((r) => r.id === rosterId)) {
      return fail(400, `Unknown speaker: ${rosterId}`);
    }
    const guessed = (voice.basis ?? (voice.provenance === 'operator' ? 'operator' : 'order')) === 'order';
    if (voice.roster_id === rosterId && (rosterId === null || !guessed)) {
      return fail(409, `Voice ${diarizationId} is already ${nameOf(rosterId)}.`);
    }

    // If someone else holds that entry the binder swaps the two (feed/speakers/binder.ts).
    const occupant = rosterId === null ? undefined : speakers.bindings().find((b) => b.roster_id === rosterId && b.diarization_id !== diarizationId);
    try {
      reassign(diarizationId, rosterId, scope);
    } catch (error) {
      return fail(500, `Could not reassign: ${error instanceof Error ? error.message : String(error)}`);
    }
    const scoped = scope ? ` (${scope})` : '';
    if (voice.roster_id === rosterId) {
      c.note(OPERATOR_ID, 'reassignSpeaker', `voice ${diarizationId} confirmed as ${rosterId}${scoped}`);
      return ok(`Voice ${diarizationId} confirmed as ${nameOf(rosterId)}.`);
    }
    c.note(OPERATOR_ID, 'reassignSpeaker', `voice ${diarizationId} -> ${rosterId ?? 'null'}${scoped}`);
    return ok(
      occupant
        ? `Voice ${diarizationId} is now ${nameOf(rosterId)}; voice ${occupant.diarization_id} took ${nameOf(voice.roster_id)}.`
        : `Voice ${diarizationId} is now ${nameOf(rosterId)}.`,
    );
  }

  function swapSpeakers(a: number, b: number): ActionResult {
    if (a === b) return fail(400, 'Pick two different voices.');
    const bindings = speakers.bindings();
    const va = bindings.find((x) => x.diarization_id === a);
    const vb = bindings.find((x) => x.diarization_id === b);
    if (!va || !vb) return fail(404, 'Both voices must have been heard.');
    if (va.roster_id === null && vb.roster_id === null) return fail(409, 'Neither voice is bound to anyone.');

    // One binder call. Handing voice `a` the entry voice `b` holds makes the binder swap
    // the pair; if `b` holds nothing, handing `b` the entry `a` holds does the same.
    // Either way exactly two `speaker.reassigned` events are emitted, in this order:
    //   1. { diarization_id: <named voice>, from: <its entry>, to: <the other's entry> }
    //   2. { diarization_id: <the other voice>, from: <the other's entry>, to: <named voice's entry> }
    const [named, other] = vb.roster_id !== null ? [va, vb] : [vb, va];
    try {
      reassign(named.diarization_id, other.roster_id);
    } catch (error) {
      return fail(500, `Could not swap: ${error instanceof Error ? error.message : String(error)}`);
    }
    c.note(OPERATOR_ID, 'swapSpeakers', `voice ${a} <-> voice ${b}`);
    return ok(`Swapped: voice ${a} is now ${nameOf(vb.roster_id)}, voice ${b} is now ${nameOf(va.roster_id)}.`);
  }

  function acceptSpeakerSuggestion(id: string): ActionResult {
    const suggestion = speakers.suggestions?.().find((s) => s.id === id);
    if (!suggestion) return fail(404, 'That suggestion is no longer open.');
    const result = reassignSpeaker(suggestion.diarization_id, suggestion.roster_id);
    // Whether it moved or the voice already was that person, the proposal is spent.
    speakers.dismissSuggestion?.(id);
    return result;
  }

  function dismissSpeakerSuggestion(id: string): ActionResult {
    if (!speakers.suggestions?.().some((s) => s.id === id)) return fail(404, 'That suggestion is no longer open.');
    // Nothing in the session changes, so there is nothing to attribute in the operator trail.
    speakers.dismissSuggestion?.(id);
    return ok('Suggestion dismissed.');
  }

  /**
   * The operator looked after a reconnect and the names are right. This must NOT go through
   * `reassign`: a same-binding `speaker.reassigned` would read, to the rhetoric track, as the
   * target of a finding having changed — and it retracts those. It clears the alert and
   * nothing else.
   */
  function confirmSpeakerLabels(): ActionResult {
    if (state.snapshot().health.speaker_labels_stale === null) {
      return fail(409, 'No speaker-label notice is open.');
    }
    if (!deps.confirmSpeakerLabels) return fail(409, 'This process cannot confirm speaker labels.');
    if (!deps.confirmSpeakerLabels()) return fail(409, 'No speaker-label notice is open.');
    c.note(OPERATOR_ID, 'confirmSpeakerLabels', 'names checked after reconnect, unchanged');
    return ok('Names confirmed. Notice cleared.');
  }

  // ── Scenes ────────────────────────────────────────────────────────────────

  const SCENE_NOTE: Record<string, string> = {
    starting: 'Starting-soon slate is up.',
    live: 'Back to the debate.',
    brb: 'Be-right-back slate is up. Checking continues; cards due now are not shown.',
    recap: 'Recap slate is up.',
  };

  function setScene(scene: string): ActionResult {
    if (!isScene(scene)) return fail(400, `Unknown scene: ${scene}`);
    if (!deps.scene) return fail(409, 'This process has no scenes.');
    let changed: boolean;
    try {
      changed = deps.scene.set(scene);
    } catch (error) {
      return fail(500, `Could not record the scene change: ${String(error)}`);
    }
    if (!changed) return fail(409, `Already on ${scene}.`);
    c.note(OPERATOR_ID, 'setScene', scene);
    return ok(SCENE_NOTE[scene] ?? `Scene: ${scene}.`);
  }

  return {
    veto,
    setReason,
    pullNewest,
    pullAll,
    pin,
    unpin,
    pinNewest,
    correct,
    killTrack,
    reviveTrack,
    killAll,
    reviveAll,
    reassignSpeaker,
    swapSpeakers,
    acceptSpeakerSuggestion,
    dismissSpeakerSuggestion,
    confirmSpeakerLabels,
    setScene,
    undo,
    undoInfo,
  };
}
