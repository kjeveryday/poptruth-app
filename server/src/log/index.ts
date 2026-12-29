// ── Public log — public surface ───────────────────────────────────────────────
//
// The log: a transcript with the ratings that aired attached, served live to a
// browser, reviewable by the operator, and exportable as one file. Import from here
// rather than reaching into individual files.
//
// Non-goals of this component: no judgment (it rates nothing), no model calls, no
// writes to the event log. Grades are the operator's, in their own file.

export { computeLog, normalizeSource } from './projection.ts';
export type { ComputeLogOptions } from './projection.ts';

export { DEFAULT_DELAY_S, delayedCutoff, filterRevealed, revealMediaTs, sessionStartWallMs } from './reveal.ts';

export { LogHub } from './hub.ts';
export type { LogHubOptions, StreamMessage, StreamServerInfo } from './hub.ts';

export { createLogServer, isLocalRequest, findVerdict } from './server.ts';
export type { LogServer, LogServerOptions } from './server.ts';

export { GradeStore, computeAccuracy, parseMarks, MIN_GRADED_FOR_PERCENTAGE } from './grades.ts';

export { ReadOnlyEventLog } from './reader.ts';
export type { LogEventSource, LogSessionInfo } from './reader.ts';

export { buildExport, jsonForScript } from './export.ts';
export type { ExportData, ExportOptions, ExportResult } from './export.ts';

export { buildMethodology, loadAllowlistInfo, loadBlocklistInfo } from './methodology.ts';
export type { BlocklistInfo, MethodologyData } from './methodology.ts';

export type * from './types.ts';
