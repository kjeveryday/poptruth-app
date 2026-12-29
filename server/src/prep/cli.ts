// ── build-dossier command ─────────────────────────────────────────────────────
//
// The logic behind scripts/build-dossier.ts, with every side effect (files, keys, the
// network, the model) injected so the whole command is testable without any of them.
//
// Two modes, and only one of them can spend anything:
//
//   (default)     Writes a SCAFFOLD: the event and roster, no facts. Free, offline. This
//                 is also the starting point for a dossier written entirely by hand.
//   --live        Prints an estimate of every call it would make and EXITS. Nothing runs.
//   --live --yes  Runs the estimate's calls: search, page fetches, Sonnet 5 drafting.
//
// A draft is written with every fact `vetted: false`; the loader will refuse it until the
// owner has checked each fact against its source (docs/PREP.md).

import { parseArgs } from 'node:util';
import type { LlmClient } from '../llm/index.ts';
import type { Retriever } from '../verdict/types.ts';
import { draftDossier, estimateDraftRun, formatEstimate, type DraftParticipantInput, type PageFetcher } from './draft.ts';
import { DOSSIER_VERSION, EVENT_TYPES, type Dossier, type EventType } from './types.ts';
import { DossierValidationError, validateDossier } from './validate.ts';

export const DEFAULT_TOPICS = ['economy', 'health-care', 'immigration', 'education', 'public-safety'] as const;
export const DEFAULT_OUT = 'dossier.draft.json';

export interface LiveKit {
  retriever: Retriever;
  retrieverName: 'serper' | 'native-web-search' | 'fixture';
  llm: LlmClient;
  pages: PageFetcher;
}

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  exists(path: string): boolean;
  write(path: string, text: string): void;
  now(): Date;
}

export interface CliDeps {
  io: CliIo;
  /** Builds the live kit from the environment; throws a readable error when a key is missing. */
  makeLive?: () => LiveKit;
}

export const USAGE = `Usage: build-dossier --event-title <t> --event-date <YYYY-MM-DD> --participant "<Full Name>[:<Short>]" ... [options]

  --event-title <t>        required
  --event-date <date>      required, YYYY-MM-DD
  --event-type <type>      ${EVENT_TYPES.join(' | ')} (default debate)
  --participant "<spec>"   repeatable, required. "Dana Cho:Cho" (short name after the colon;
                           default: the last word)
  --moderator "<name>"     repeatable. Moderators are written FIRST: speakers bind to the roster in order.
  --topics a,b,c           topics to research (default: ${DEFAULT_TOPICS.join(',')})
  --out <path>             default ${DEFAULT_OUT}
  --force                  overwrite --out if it exists
  --live                   print an estimate of the calls a real draft would make, then exit
  --yes                    with --live: actually run them (search, page fetches, Sonnet 5)
  --pages <n>              pages read per search with --live (default 3)

Without --live this only writes a scaffold (event + roster, no facts). Nothing is searched, fetched or billed.`;

class UsageError extends Error {}

// ── Argument handling ─────────────────────────────────────────────────────────

function rosterIdFor(short: string): string {
  const slug = short.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (slug === '') throw new UsageError(`cannot derive a roster id from "${short}"`);
  return `spk_${slug}`;
}

function parseParticipant(spec: string): DraftParticipantInput {
  const [fullRaw = '', shortRaw] = spec.split(':');
  const full_name = fullRaw.trim();
  if (full_name === '') throw new UsageError(`--participant has an empty name: "${spec}"`);
  const name = (shortRaw?.trim() || full_name.split(/\s+/).at(-1)) as string;
  return { roster_id: rosterIdFor(name), name, full_name, role: 'participant' };
}

function parseModerator(spec: string): DraftParticipantInput {
  const name = spec.trim();
  if (name === '') throw new UsageError('--moderator has an empty name');
  return { roster_id: rosterIdFor(name), name, role: 'moderator' };
}

export interface ParsedCommand {
  event: Dossier['event'];
  roster: DraftParticipantInput[];
  topics: string[];
  out: string;
  force: boolean;
  live: boolean;
  yes: boolean;
  pages: number;
}

export function parseCommand(argv: string[]): ParsedCommand | 'help' {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'event-title': { type: 'string' },
        'event-date': { type: 'string' },
        'event-type': { type: 'string' },
        participant: { type: 'string', multiple: true },
        moderator: { type: 'string', multiple: true },
        topics: { type: 'string' },
        out: { type: 'string' },
        force: { type: 'boolean' },
        live: { type: 'boolean' },
        yes: { type: 'boolean' },
        pages: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  if (values.help) return 'help';

  const title = values['event-title'];
  const date = values['event-date'];
  if (!title) throw new UsageError('--event-title is required');
  if (!date) throw new UsageError('--event-date is required');
  const type = (values['event-type'] ?? 'debate') as EventType;
  if (!(EVENT_TYPES as readonly string[]).includes(type)) {
    throw new UsageError(`--event-type must be one of ${EVENT_TYPES.join(', ')}`);
  }
  if ((values.participant ?? []).length === 0) throw new UsageError('at least one --participant is required');
  if (values.yes && !values.live) throw new UsageError('--yes only means something with --live');

  const roster = [...(values.moderator ?? []).map(parseModerator), ...(values.participant ?? []).map(parseParticipant)];
  const ids = new Set<string>();
  for (const r of roster) {
    if (ids.has(r.roster_id)) throw new UsageError(`two roster entries would both be ${r.roster_id}; give one a different short name`);
    ids.add(r.roster_id);
  }

  const topics = values.topics ? values.topics.split(',').map((t) => t.trim()).filter(Boolean) : [...DEFAULT_TOPICS];
  if (topics.length === 0) throw new UsageError('--topics is empty');

  const pages = values.pages === undefined ? 3 : Number(values.pages);
  if (!Number.isInteger(pages) || pages < 1 || pages > 6) throw new UsageError('--pages must be an integer from 1 to 6');

  return {
    event: { title, date, type },
    roster,
    topics,
    out: values.out ?? DEFAULT_OUT,
    force: values.force ?? false,
    live: values.live ?? false,
    yes: values.yes ?? false,
    pages,
  };
}

// ── The command ───────────────────────────────────────────────────────────────

function scaffold(cmd: ParsedCommand): Dossier {
  return {
    dossier_version: DOSSIER_VERSION,
    event: cmd.event,
    participants: cmd.roster.map((r) => ({ ...r, ...(r.role === 'participant' ? { facts: [] } : {}) })),
  };
}

const serialise = (d: Dossier): string => `${JSON.stringify(d, null, 2)}\n`;

/** Returns the process exit code. 0 ok · 1 runtime failure · 2 bad usage. */
export async function runBuildDossier(argv: string[], deps: CliDeps): Promise<number> {
  const { io } = deps;
  try {
    const cmd = parseCommand(argv);
    if (cmd === 'help') {
      io.out(`${USAGE}\n`);
      return 0;
    }

    // The scaffold doubles as validation of the event and roster before anything is spent.
    const base = scaffold(cmd);
    validateDossier(base);

    if (io.exists(cmd.out) && !cmd.force) {
      throw new UsageError(`${cmd.out} already exists; pass --force to overwrite it, or choose another --out`);
    }

    if (!cmd.live) {
      io.write(cmd.out, serialise(base));
      io.out(
        `Wrote a scaffold to ${cmd.out}: ${cmd.roster.length} roster entr${cmd.roster.length === 1 ? 'y' : 'ies'}, no facts.\n` +
          `Add facts by hand, or run again with --live to have a draft proposed. See docs/PREP.md.\n`,
      );
      return 0;
    }

    if (deps.makeLive === undefined) throw new UsageError('--live is not available in this build');
    const kit = deps.makeLive();
    const people = cmd.roster.filter((r) => r.role === 'participant').length;
    const estimate = estimateDraftRun({
      participants: people,
      topics: cmd.topics.length,
      pages_per_query: cmd.pages,
      retriever: kit.retrieverName,
    });
    io.out(`A live draft for ${people} participant(s) x ${cmd.topics.length} topic(s) would make:\n${formatEstimate(estimate, kit.retrieverName)}\n`);

    if (!cmd.yes) {
      io.out('\nNothing was run. Re-run with --yes to proceed.\n');
      return 0;
    }

    io.out('\nRunning.\n');
    const result = await draftDossier({
      event: cmd.event,
      participants: cmd.roster,
      topics: cmd.topics,
      retriever: kit.retriever,
      pages: kit.pages,
      llm: kit.llm,
      pagesPerQuery: cmd.pages,
      now: io.now,
      onProgress: (line) => io.out(`  ${line}\n`),
    });
    io.write(cmd.out, serialise(result.dossier));

    const facts = result.dossier.participants.reduce((n, p) => n + (p.facts?.length ?? 0), 0);
    io.out(`\nWrote ${facts} unvetted draft fact(s) to ${cmd.out}.\n`);
    if (result.attention.length > 0) {
      io.out(`\nNeeds your attention (${result.attention.length}):\n${result.attention.map((a) => `  - ${a}`).join('\n')}\n`);
    }
    io.out('\nEvery fact is "vetted": false. Open each source, confirm the quote is really there, fix or delete the fact, then set "vetted": true.\n');
    return 0;
  } catch (err) {
    if (err instanceof UsageError || err instanceof DossierValidationError) {
      io.err(`${err.message}\n`);
      return 2;
    }
    io.err(`build-dossier failed: ${(err as Error).message}\n`);
    return 1;
  }
}
