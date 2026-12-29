// ── Speakers — public surface ─────────────────────────────────────────────────

export { RosterSpeakerBinder, turnIdentity } from './binder.ts';
export type { BindingBasis, EvidenceBindResult, EvidenceRefusal } from './binder.ts';
export {
  ADDRESS_WINDOW_S,
  SELF_INTRO_MAX_UTTERANCES,
  SpeakerCueEngine,
  findSelfIntroduction,
  lastNamedParticipant,
  type SpeakerSuggestion,
} from './cues.ts';
export { UnconfirmedAttributionWatch } from './unconfirmed.ts';
