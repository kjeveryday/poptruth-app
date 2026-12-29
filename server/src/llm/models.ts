// ── Pinned model IDs ──────────────────────────────────────────────────────────
//
// CLAUDE.md "Model and API conventions" pins exactly two model IDs for this
// project. Every other component builds on server/src/llm/client.ts, whose
// LlmClient interface only accepts these two literal types — a caller cannot
// pass an arbitrary string and have it compile.
//
// Non-goals: no model registry, no capability lookup, no third model. If a
// future track needs a different model, that is a CLAUDE.md change, not a
// call-site override.

/** Fast / high-frequency classification (CLAUDE.md). */
export const HAIKU_4_5 = 'claude-haiku-4-5-20251001' as const;

/** Judgment, grounded verdicts, rhetoric (CLAUDE.md). */
export const SONNET_5 = 'claude-sonnet-5' as const;

export type ModelId = typeof HAIKU_4_5 | typeof SONNET_5;
