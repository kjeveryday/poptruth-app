// ── Grading sheet — importing an exported grades file ─────────────────────────
//
// The grading sheet exports a JSON file. This loads it into the run's grading file
// (`<run>-grades.db`, log/grades.ts) so the log page, the export's accuracy figure and
// anything else that reads grades sees the same marks.
//
// The grades table has three marks and a note. The sheet asks more, so:
//   speaker_ok ← "Speaker correct"
//   verdict_ok ← "Rating correct"
//   source_ok  ← "Sources support the rating"
//   note       ← the comment, then one line listing whatever else was answered (claim
//                extracted, should it have aired, correct rating, severity, and any
//                "unsure", which the table can only store as unmarked)
// Not-rated claims, missed-claim flags and the overall comment have no place in the
// table; they stay in the JSON, which the script copies beside the grading file.
//
// Non-goals:
//   - No deleting. An entry with nothing to say is skipped, never used to clear a mark
//     made on the log page.
//   - No writes to the event log.

import type { Envelope } from '../core/envelope.ts';
import type { GradeStore } from '../log/grades.ts';
import { computeLog } from '../log/projection.ts';
import { findVerdict } from '../log/server.ts';
import type { GradeMarks, Mark } from '../log/types.ts';

export const GRADES_FORMAT = 'poptruth-grades';
export const GRADES_VERSION = 1;
/** The log page's API refuses longer notes (log/grades.ts parseMarks), so a note is kept under it. */
export const NOTE_MAX = 2000;

type Answer = 'yes' | 'no' | 'unsure';

export interface SheetVerdictGrade {
  extraction_ok?: Answer;
  speaker_ok?: Answer;
  rating_ok?: Answer;
  sources_ok?: Answer;
  should_air?: Answer;
  correct_rating?: string;
  severity?: string;
  comment?: string;
}

export interface GradesFile {
  format: typeof GRADES_FORMAT;
  v: typeof GRADES_VERSION;
  session_id: string;
  verdicts: Record<string, SheetVerdictGrade>;
  unrated: Record<string, unknown>;
  missed: Record<string, unknown>;
  overall: string;
}

export interface ImportResult {
  /** Verdict ids written to the grading file. */
  saved: string[];
  /** Entries with nothing the table can hold. */
  skipped: string[];
  /** Ids that are not a rated claim in this session. */
  unknown: string[];
  /** Notes cut to NOTE_MAX. The JSON copy keeps the full text. */
  truncated: string[];
  /** Kept in the JSON only. */
  unrated: number;
  missed: number;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Check the file's shape and that it belongs to this session. Throws with a reason. */
export function parseGradesFile(raw: unknown, sessionId: string): GradesFile {
  if (!isObj(raw) || raw['format'] !== GRADES_FORMAT) throw new Error('not a PopTruth grades file');
  if (raw['v'] !== GRADES_VERSION) throw new Error(`grades file version ${String(raw['v'])}; this importer reads ${GRADES_VERSION}`);
  if (raw['session_id'] !== sessionId) throw new Error(`grades are for session ${String(raw['session_id'])}, not ${sessionId}`);
  return {
    format: GRADES_FORMAT,
    v: GRADES_VERSION,
    session_id: sessionId,
    verdicts: isObj(raw['verdicts']) ? (raw['verdicts'] as Record<string, SheetVerdictGrade>) : {},
    unrated: isObj(raw['unrated']) ? raw['unrated'] : {},
    missed: isObj(raw['missed']) ? raw['missed'] : {},
    overall: typeof raw['overall'] === 'string' ? raw['overall'] : '',
  };
}

const toMark = (a: unknown): Mark => (a === 'yes' ? true : a === 'no' ? false : null);

const SEVERITY_TEXT: Record<string, string> = {
  none: 'none',
  minor: 'minor',
  major: 'major',
  on_air_error: 'would be an on-air error',
};

/** The comment, then the answers the table has no column for. Empty when there is neither. */
export function composeNote(g: SheetVerdictGrade): string {
  const extra: string[] = [];
  const ans = (label: string, a: unknown): void => {
    if (a === 'yes' || a === 'no' || a === 'unsure') extra.push(`${label}: ${a}`);
  };
  ans('claim extracted', g.extraction_ok);
  if (g.speaker_ok === 'unsure') extra.push('speaker: unsure');
  if (g.rating_ok === 'unsure') extra.push('rating: unsure');
  if (g.sources_ok === 'unsure') extra.push('sources: unsure');
  ans('should air', g.should_air);
  if (typeof g.correct_rating === 'string' && g.correct_rating !== '') extra.push(`correct rating: ${g.correct_rating}`);
  if (typeof g.severity === 'string' && g.severity !== '') extra.push(`severity: ${SEVERITY_TEXT[g.severity] ?? g.severity}`);
  const comment = typeof g.comment === 'string' ? g.comment.trim() : '';
  const line = extra.length ? `[grading sheet] ${extra.join(' · ')}` : '';
  return [comment, line].filter((s) => s !== '').join('\n');
}

export function gradeMarks(g: SheetVerdictGrade): GradeMarks {
  return { speaker_ok: toMark(g.speaker_ok), verdict_ok: toMark(g.rating_ok), source_ok: toMark(g.sources_ok), note: composeNote(g) };
}

export function importGrades(store: GradeStore, sessionId: string, events: readonly Envelope[], file: GradesFile): ImportResult {
  const projection = computeLog(sessionId, events, { audience: 'operator' });
  const result: ImportResult = {
    saved: [],
    skipped: [],
    unknown: [],
    truncated: [],
    unrated: Object.keys(file.unrated).length,
    missed: Object.keys(file.missed).length,
  };
  for (const [id, raw] of Object.entries(file.verdicts)) {
    const claim = findVerdict(projection, id);
    if (claim === null) {
      result.unknown.push(id);
      continue;
    }
    const marks = gradeMarks(isObj(raw) ? raw : {});
    if (marks.speaker_ok === null && marks.verdict_ok === null && marks.source_ok === null && marks.note === '') {
      result.skipped.push(id);
      continue;
    }
    if (marks.note.length > NOTE_MAX) {
      marks.note = `${marks.note.slice(0, NOTE_MAX - 1)}…`;
      result.truncated.push(id);
    }
    store.save(sessionId, id, marks, {
      speaker_key: claim.speaker.key,
      speaker_label: claim.speaker.label,
      verdict: claim.verdict ?? 'WITHDRAWN',
      claim: claim.claim,
    });
    result.saved.push(id);
  }
  return result;
}
