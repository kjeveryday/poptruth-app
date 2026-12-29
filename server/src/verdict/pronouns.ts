// ── Dismissive pronoun resolution ────────────────────────────────────────────
//
// PRD verdict-track.md §2: "resolveDismissivePronouns() ... Rewrites 'coming
// from someone who...' to a name before the model sees it. Genuinely useful
// and hard-won." It was ported near-verbatim from service-worker-ex.js and
// listed as something to take as-is: "tuned, debugged, and correct."
//
// ADVERSARIAL-REVIEW FINDING (this file's reason for the guarded version
// below): the port was never tested for FALSE substitutions. This function
// rewrites transcript text before the model ever sees it — a wrong
// substitution silently changes which claim gets fact-checked, and about
// which named person, and nothing downstream can detect it, because the
// model only ever sees the rewritten text. That is a materially different
// risk profile than "the regex missed a case".
//
// server/fixtures/verdict/pronoun-substitutions.json is the measured fixture:
// 14 true-positive cases (the patterns below, each exercised at least once),
// ~15 false-positive cases (text that superficially matches but must NOT be
// rewritten — quotations, a dismissive construction about a third party who
// isn't the tracked opponent, a plural pronoun mapped to a singular name,
// self-referential use), and edge cases (no opponent known, the opponent's
// own name already present, multiple candidate referents). pronouns.test.ts
// runs both algorithms against every case and reports a false-substitution
// rate.
//
// MEASURED RESULT (see pronouns.test.ts "false-substitution rate" test for
// the live numbers, and the task report for the point-in-time figures):
// legacyResolveDismissivePronouns has NO guard against any of these — every
// false-positive case in the fixture that matches one of its 11 regexes gets
// rewritten, because the function has no way to tell "this text superficially
// matches" from "this text is actually about the tracked opponent". The
// fixture's false-positive rate for the legacy function is the ceiling this
// file exists to lower.
//
// THE FIX: three narrow, general-purpose guards, applied uniformly to every
// pattern rather than one bespoke rule per pattern (see §3.2 non-goals below
// for why nothing pattern-specific was added). Each guard's failure mode is
// "skip a real substitution", never "produce a wrong one" — consistent with
// the critical constraint from the task: an unrewritten dismissive
// construction costs one slightly-worse claim extraction; a wrong
// substitution puts the wrong person's name on a fact-check, and those costs
// are not symmetric.
//
//   1. Quoted-span guard — a match inside a double-quoted span (straight or
//      curly quotes) is left alone. A quotation is somebody's actual words;
//      rewriting the substance of a quote changes the historical record, not
//      just a paraphrase.
//   2. Competing-named-referent guard — if a capitalized, non-clause-initial
//      name token that is NOT the speaker or the opponent appears earlier in
//      the same clause, the referent is treated as ambiguous (it is at least
//      as likely to be that other person) and the match is left alone. This
//      is deliberately coarse (a capitalization heuristic, not NER — see the
//      non-goals below) and deliberately biased to over-trigger: an
//      unrelated capitalized word suppressing a legitimate rewrite is a safe
//      failure, per the constraint above.
//   3. "Charged" money-context guard — "charged" is the one legal term in the
//      list that is also ordinary billing vocabulary ("charged $75", "charged
//      a late fee"). When a dollar figure appears shortly after "charged",
//      that is a fee, not an accusation, and the match is left alone.
//
// What this fix deliberately does NOT do (measured, not assumed, to matter):
//   - It does not catch every false positive in the fixture. Self-referential
//     use ("it's rich coming from someone who used to say the same thing
//     myself") and single-quoted quotations are documented residual gaps in
//     the fixture (`fixed_by_guard: false`) — both require real coreference
//     resolution or quote-style detection this function does not attempt.
//     Solving those is real NLP-based coref, which the original PRD rules
//     out by name ("no attempt to make this smarter than the original... no
//     NLP-based coref"). The guards above are conservative, structural
//     signals, not a rewrite of the approach.
//   - It does not add or remove any pattern. All eleven regexes below are
//     the ones service-worker-ex.js has; nothing pattern-specific was added
//     to chase an individual fixture case (e.g. no special-casing of "from
//     them" beyond what the general guards already catch), per the
//     "measure, then change only what the measurement justifies" instruction.
//
// `legacyResolveDismissivePronouns` below is the original function, kept
// verbatim and exported so the before/after comparison is honest and
// re-runnable — the same pattern dedup.ts uses for `legacyIsDuplicate`.

/**
 * The original, unguarded port. Same regexes, same order, same replacement
 * rules as service-worker-ex.js's resolveDismissivePronouns() — kept for the
 * before/after comparison in pronouns.test.ts, not used on the live path.
 */
export function legacyResolveDismissivePronouns(
  text: string,
  speakerLabel: string | null,
  opponentLabel: string | null,
): string {
  void speakerLabel;
  if (!opponentLabel) return text;

  let t = text;

  // ── dismissive third-person framing ──────────────────────────────────────
  t = t.replace(/coming from someone who/gi, `coming from ${opponentLabel} who`);
  t = t.replace(/said by someone who/gi, `said by ${opponentLabel} who`);
  t = t.replace(/from (?:a )?(?:man|woman|guy|person) who/gi, `from ${opponentLabel} who`);
  t = t.replace(/\bfrom him\b/gi, `from ${opponentLabel}`);
  t = t.replace(/\bfrom her\b/gi, `from ${opponentLabel}`);
  t = t.replace(/\bfrom them\b/gi, `from ${opponentLabel}`);
  t = t.replace(/that's rich coming from/gi, `that's rich coming from ${opponentLabel},`);

  // ── second-person attacks with legal language ────────────────────────────
  t = t.replace(/\byou(?:'ve| have)? been found liable/gi, `${opponentLabel} has been found liable`);
  t = t.replace(/\byou were found liable/gi, `${opponentLabel} was found liable`);

  const legalRe = new RegExp(
    "\\byou(?:'ve| have| were| are| got)\\s+(?:been\\s+)?(prosecuted|convicted|indicted|sentenced|charged|arrested|impeached)",
    'gi',
  );
  t = t.replace(legalRe, (match: string, term: string) => {
    const past = match.toLowerCase().includes('were') ? 'was' : 'has been';
    return `${opponentLabel} ${past} ${term}`;
  });

  // ── third-person he/she with legal language only ─────────────────────────
  const thirdRe = new RegExp(
    '\\b(he|she)\\s+(has been|was|have been|were)\\s+(prosecuted|convicted|indicted|found liable|sentenced|charged|arrested)',
    'gi',
  );
  t = t.replace(
    thirdRe,
    (_match: string, _pronoun: string, tense: string, term: string) => `${opponentLabel} ${tense} ${term}`,
  );

  return t;
}

// ── Guards ────────────────────────────────────────────────────────────────────

/**
 * Index ranges (exclusive of the quote chars themselves) covered by paired
 * double/curly quotes. Straight `"` and curly `“`/`”` are all treated as the
 * same marker and paired up in the order they appear — deliberately simple
 * (not open/close-aware) since transcript sources are inconsistent about
 * which glyph they emit. Single quotes are NOT included: they collide with
 * contractions ("that's", "you've") too often to use as a quotation signal
 * without a real tokenizer, so single-quoted attributions are a documented
 * residual gap (see the file header and the fixture's `fixed_by_guard: false`
 * entries).
 */
function quotedSpans(text: string): Array<[number, number]> {
  const positions: number[] = [];
  const re = /["“”]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) positions.push(m.index);

  const spans: Array<[number, number]> = [];
  for (let i = 0; i + 1 < positions.length; i += 2) {
    const start = positions[i];
    const end = positions[i + 1];
    if (start !== undefined && end !== undefined) spans.push([start, end]);
  }
  return spans;
}

function isInsideQuotes(index: number, spans: ReadonlyArray<[number, number]>): boolean {
  return spans.some(([s, e]) => index > s && index < e);
}

/** Capitalized single- or two-word tokens — a personal-name heuristic, not NER. */
const NAME_TOKEN_RE = /\b[A-Z][a-zA-Z'-]+(?:\s+[A-Z][a-zA-Z'-]+)?\b/g;

/**
 * True when a capitalized name-like token that is neither the speaker nor
 * the opponent appears earlier in the same clause as the match. That is
 * positive evidence the dismissive construction may be about that other
 * person, not the tracked opponent — ambiguous enough that, per the "when in
 * doubt, do not substitute" constraint, the match should be left alone.
 *
 * "Clause" is approximated as the span since the previous sentence-ending
 * punctuation, newline, or closing bracket (windows are formatted one
 * numbered line per utterance as "[i] [speaker_label] text" — see
 * fast-pass.ts's formatTranscript — so both a newline and a ']' closing the
 * "[speaker_label]" prefix are as good a boundary as a period; without the
 * ']' boundary, the bracketed label itself would count as "preceding text"
 * and the first real word of every single line would look non-clause-initial,
 * causing the guard to over-fire on realistic transcript input). A token
 * flush against the start of that span is skipped: ordinary sentence-initial
 * capitalization ("That's rich coming from...") is not a name, and treating
 * it as one would suppress every sentence-initial true positive in the
 * fixture.
 */
function hasCompetingNamedReferent(
  text: string,
  matchIndex: number,
  speakerLabel: string | null,
  opponentLabel: string,
): boolean {
  const sentenceStart = Math.max(
    text.lastIndexOf('.', matchIndex - 1),
    text.lastIndexOf('!', matchIndex - 1),
    text.lastIndexOf('?', matchIndex - 1),
    text.lastIndexOf('\n', matchIndex - 1),
    text.lastIndexOf(']', matchIndex - 1),
  );
  const clauseStart = sentenceStart === -1 ? 0 : sentenceStart + 1;
  const preceding = text.slice(clauseStart, matchIndex);

  const speakerWords = new Set((speakerLabel ?? '').toLowerCase().split(/\s+/).filter(Boolean));
  const opponentWords = new Set(opponentLabel.toLowerCase().split(/\s+/).filter(Boolean));

  NAME_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NAME_TOKEN_RE.exec(preceding))) {
    const isClauseInitial = preceding.slice(0, m.index).trim().length === 0;
    if (isClauseInitial) continue;

    const words = m[0].toLowerCase().split(/\s+/);
    const isSpeakerOrOpponent = words.some((w) => speakerWords.has(w) || opponentWords.has(w));
    if (!isSpeakerOrOpponent) return true;
  }
  return false;
}

/** "charged" followed shortly by a dollar figure is a fee, not an accusation. */
function isDollarFigureNearby(text: string, fromIndex: number): boolean {
  return /\$\s?\d/.test(text.slice(fromIndex, fromIndex + 20));
}

/**
 * `String.replace(regex, fn)` with a per-match veto: `shouldSkip` sees the
 * match and the text it matched against (the guards above need the
 * surrounding text, which a bare replacer callback doesn't get) and, when it
 * returns true, the original matched text is kept instead of the rewrite.
 */
function guardedReplace(
  text: string,
  regex: RegExp,
  buildReplacement: (match: RegExpExecArray) => string,
  shouldSkip: (match: RegExpExecArray, text: string) => boolean,
): string {
  const spans = quotedSpans(text);
  let result = '';
  let lastIndex = 0;
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    result += text.slice(lastIndex, m.index);
    result += isInsideQuotes(m.index, spans) || shouldSkip(m, text) ? m[0] : buildReplacement(m);
    lastIndex = m.index + m[0].length;
    if (re.lastIndex === m.index) re.lastIndex++; // no zero-length matches below, but stay safe
  }
  result += text.slice(lastIndex);
  return result;
}

// ── Guarded resolution ───────────────────────────────────────────────────────

/**
 * Rewrites dismissive third-person and second-person framing — "coming from
 * someone who...", "you were convicted...", "he has been indicted..." — into
 * an explicit name, so the model downstream never has to guess who a pronoun
 * refers to. Returns `text` unchanged when there is no opponent to resolve
 * against (e.g. only one participant has spoken so far this session).
 *
 * Same eleven patterns, same order, same replacement text as
 * `legacyResolveDismissivePronouns()` — see the file header for what changed
 * and why: three narrow guards (quoted spans, a competing named referent, a
 * "charged $N" money context) veto a match that structurally could name the
 * wrong person, biased toward under-firing per the "when in doubt, do not
 * substitute" constraint.
 *
 * `speakerLabel` is accepted for signature parity with the original — it was
 * unused in service-worker-ex.js's body too, and is consulted here only to
 * exclude the *speaker's* own name from the competing-referent guard, and to
 * refuse outright when the speaker IS the opponent (see below). Only
 * `opponentLabel` drives any replacement; every pattern rewrites a reference
 * to the *other* participant, never the current speaker.
 */
export function resolveDismissivePronouns(
  text: string,
  speakerLabel: string | null,
  opponentLabel: string | null,
): string {
  if (!opponentLabel) return text;
  // The "opponent" is the speaker themself: the caller computed the opponent
  // relative to someone else (the window's dominant speaker) and this line was
  // spoken by the other side. Every pattern here rewrites a reference to the
  // OTHER participant, so substituting would put the speaker's own name on an
  // accusation they made about someone else — the wrong name on a claim.
  if (speakerLabel !== null && speakerLabel === opponentLabel) return text;

  const competing = (m: RegExpExecArray, t: string) =>
    hasCompetingNamedReferent(t, m.index, speakerLabel, opponentLabel);

  let t = text;

  // ── dismissive third-person framing ──────────────────────────────────────
  t = guardedReplace(t, /coming from someone who/gi, () => `coming from ${opponentLabel} who`, competing);
  t = guardedReplace(t, /said by someone who/gi, () => `said by ${opponentLabel} who`, competing);
  t = guardedReplace(
    t,
    /from (?:a )?(?:man|woman|guy|person) who/gi,
    () => `from ${opponentLabel} who`,
    competing,
  );
  t = guardedReplace(t, /\bfrom him\b/gi, () => `from ${opponentLabel}`, competing);
  t = guardedReplace(t, /\bfrom her\b/gi, () => `from ${opponentLabel}`, competing);
  t = guardedReplace(t, /\bfrom them\b/gi, () => `from ${opponentLabel}`, competing);
  t = guardedReplace(
    t,
    /that's rich coming from/gi,
    () => `that's rich coming from ${opponentLabel},`,
    competing,
  );

  // ── second-person attacks with legal language ────────────────────────────
  t = guardedReplace(
    t,
    /\byou(?:'ve| have)? been found liable/gi,
    () => `${opponentLabel} has been found liable`,
    competing,
  );
  t = guardedReplace(t, /\byou were found liable/gi, () => `${opponentLabel} was found liable`, competing);

  const legalRe = new RegExp(
    "\\byou(?:'ve| have| were| are| got)\\s+(?:been\\s+)?(prosecuted|convicted|indicted|sentenced|charged|arrested|impeached)",
    'gi',
  );
  t = guardedReplace(
    t,
    legalRe,
    (m) => {
      const term = m[1] ?? '';
      const past = m[0].toLowerCase().includes('were') ? 'was' : 'has been';
      return `${opponentLabel} ${past} ${term}`;
    },
    (m, txt) => {
      const term = (m[1] ?? '').toLowerCase();
      if (term === 'charged' && isDollarFigureNearby(txt, m.index + m[0].length)) return true;
      return competing(m, txt);
    },
  );

  // ── third-person he/she with legal language only ─────────────────────────
  const thirdRe = new RegExp(
    '\\b(he|she)\\s+(has been|was|have been|were)\\s+(prosecuted|convicted|indicted|found liable|sentenced|charged|arrested)',
    'gi',
  );
  t = guardedReplace(
    t,
    thirdRe,
    (m) => `${opponentLabel} ${m[2] ?? ''} ${m[3] ?? ''}`,
    (m, txt) => {
      const term = (m[3] ?? '').toLowerCase();
      if (term === 'charged' && isDollarFigureNearby(txt, m.index + m[0].length)) return true;
      return competing(m, txt);
    },
  );

  return t;
}
