// ── What the five ratings mean ────────────────────────────────────────────────
//
// ONE place. The panel's lens prompts (panel.ts), the public methodology data
// (log/methodology.ts) and docs/event-vocabulary.md all state the ratings from here, so
// they cannot drift apart: definitions.test.ts fails if the document stops containing
// these words.
//
// The definitions and the principles are the owner's, drawn from published fact-checker
// standards. The wording of each definition is fixed; the worked examples use invented
// speakers and figures.
//
// Why this exists (2026-10-13, fifth run): the lenses were told that "a specific, checkable
// figure that is wrong is FALSE, not a rounding error", so a speaker who UNDERSTATED his own
// tally (475 events against a source's "more than 500") was rated FALSE. A rule with no sense
// of direction or materiality turns every approximate number into a falsehood.

import type { Verdict } from '../core/envelope.ts';

export interface RatingDefinition {
  verdict: Verdict;
  /** Completes the sentence "<VERDICT> — ...". Fixed wording. */
  definition: string;
  /** True for a rating that never airs. */
  never_aired?: true;
}

export const RATING_DEFINITIONS: readonly RatingDefinition[] = [
  { verdict: 'TRUE', definition: 'the primary elements of the claim are accurate and nothing significant is missing.' },
  {
    verdict: 'SUBSTANTIALLY TRUE',
    definition: 'the core is accurate; a secondary detail is off, rounded, or needs clarification.',
  },
  {
    verdict: 'MISLEADING',
    definition: 'accurate in part, but omitted or distorted context changes the overall impression.',
  },
  { verdict: 'FALSE', definition: 'the primary elements are demonstrably inaccurate.' },
  { verdict: 'UNVERIFIABLE', definition: 'the evidence does not settle it.', never_aired: true },
];

export interface RatingPrinciple {
  name: string;
  /** The instruction, as given to a lens. */
  instruction: string;
  /** One worked example. Invented speakers and figures. */
  example: string;
}

export const RATING_PRINCIPLES: readonly RatingPrinciple[] = [
  {
    name: 'Rate the specific wording as spoken',
    instruction:
      'Judge the claim as it was worded, not a stronger or weaker claim you think the speaker meant, and not the claim the evidence would be easiest to match.',
    example:
      'Claim: "Reyes cut the permit backlog to six weeks." The record shows six weeks for new applications only, and eleven weeks for all applications. The wording said the backlog, not the new-application queue, so the claim is not TRUE as worded; rate what was said.',
  },
  {
    name: 'The burden of proof is on the speaker',
    instruction:
      'A speaker who states a specific fact is the one who has to be able to support it. Evidence that is silent does not make the claim true, and it does not make it false either: when the evidence does not settle it, the rating is UNVERIFIABLE.',
    example:
      'Claim: "Cole\'s plan cuts household costs by twelve percent." No independent source gives that figure. Do not rate it TRUE because nobody disputes it, and do not rate it FALSE because nobody confirms it: UNVERIFIABLE.',
  },
  {
    name: 'Judge by what was known when it was said',
    instruction:
      'Rate the claim against the facts and records available at the time it was made. A later finding does not make an earlier statement false unless the speaker could have known.',
    example:
      'Claim, made in 2019: "The program has no known safety problems." An audit published in 2022 found problems that were not public in 2019. Rate against the 2019 record, not the 2022 audit.',
  },
  {
    name: 'No gotchas',
    instruction:
      'Do not punish a slip of the tongue, rounding, or an approximation that does not change the point being made. If the difference would not change what a reasonable listener takes away, it does not lower the rating below SUBSTANTIALLY TRUE.',
    example:
      'Claim: "About forty thousand people work there." The record says 41,400. Rounded, point unchanged: TRUE or SUBSTANTIALLY TRUE. A year misspoken and corrected in the next sentence is the same.',
  },
  {
    name: 'A number is wrong only when the difference is material and in the direction that helps the speaker',
    instruction:
      'Before calling a figure wrong, ask two questions: is the gap large enough to matter, and does the error favour the point the speaker is making? A figure that understates the speaker\'s own case is not a falsehood, and neither is a small gap in either direction. A figure that overstates the speaker\'s case by a material amount is FALSE. If you cannot tell which way the error runs, do not call it FALSE on the number alone.',
    example:
      'Claim: "I have held 475 events." A source says "more than 500". The speaker understated his own tally, so the number does not make the claim false (and campaign tallies are self-counts: weigh that). Contrast: "Unemployment is 3.1 percent" against a record of 4.1 percent is material and flatters the speaker: FALSE.',
  },
  {
    name: 'Out of context is MISLEADING, not FALSE',
    instruction:
      'When every word is accurate but the framing, the period, the comparison or what was left out changes the overall impression, the rating is MISLEADING. Reserve FALSE for claims whose primary elements are inaccurate.',
    example:
      'Claim: "Crime fell forty percent this year." True, but measured from a single unusual spike, with the multi-year trend flat: MISLEADING, not FALSE.',
  },
  {
    name: 'The same standard applies whoever is speaking',
    instruction:
      'Apply the same tolerances, the same burden and the same sourcing bar to every speaker, whatever their party, side or office, and whether or not the evidence is likely to flatter them.',
    example:
      'A rounding of 4.6 percent to "about five percent" gets the same rating from the incumbent as from the challenger.',
  },
];

/** The definitions as the lens prompts state them. */
export function renderRatingDefinitions(): string {
  const lines = RATING_DEFINITIONS.map(
    (d) => `- ${d.verdict}${d.never_aired ? ' (never aired)' : ''} — ${d.definition}`,
  );
  return [
    'InTruth publishes exactly five verdict values, and no others. These are the definitions; use them as written:',
    '',
    ...lines,
  ].join('\n');
}

/** The principles as the lens prompts state them, each with its worked example. */
export function renderRatingPrinciples(): string {
  const blocks = RATING_PRINCIPLES.map((p, i) => `${i + 1}. ${p.name}. ${p.instruction}\n   Example: ${p.example}`);
  return ['Principles for applying the definitions:', '', ...blocks].join('\n');
}
