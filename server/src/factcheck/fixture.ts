// ── Fixture known-claim matcher ───────────────────────────────────────────────
//
// Replays recorded-shape Google responses and recorded judgements so the whole lookup
// runs offline: no key, no network, no model. Same relationship to the Google matcher
// as FixtureRetriever has to SerperRetriever — it shares the pipeline, only the data
// source differs, so the screening, blocklist, cutoff and staleness logic under test is
// the production logic.
//
// The responses in fixtures/factcheck/google-responses.json were WRITTEN BY HAND from
// the public API documentation, about fictional people and fictional publishers. They
// are not recordings of the live API.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SourceBlocklist } from '../verdict/types.ts';
import type { FactCheckSearch, FactCheckSearchRequest } from './google.ts';
import { RecordedJudge, type RecordedJudgement, type SameAssertionJudge } from './judge.ts';
import { KnownClaimPipeline, type KnownClaimPipelineOptions } from './matcher.ts';
import { MATCH_CLASSES } from './types.ts';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_FACTCHECK_FIXTURE_PATH = resolve(THIS_DIR, '../../fixtures/factcheck/google-responses.json');

export interface FactCheckFixtureFile {
  /** Keyed by the exact query string the pipeline sends (the claim text). */
  responses: Array<{ query: string; response: unknown }>;
  judgements: RecordedJudgement[];
}

export function loadFactCheckFixture(filePath: string = DEFAULT_FACTCHECK_FIXTURE_PATH): FactCheckFixtureFile {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`[factcheck fixture] could not read "${filePath}": ${(err as Error).message}`);
  }
  let parsed: Partial<FactCheckFixtureFile>;
  try {
    parsed = JSON.parse(raw) as Partial<FactCheckFixtureFile>;
  } catch (err) {
    throw new Error(`[factcheck fixture] "${filePath}" is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed.responses)) {
    throw new Error(`[factcheck fixture] "${filePath}" is missing a "responses" array.`);
  }
  const judgements = parsed.judgements ?? [];
  if (!Array.isArray(judgements)) {
    throw new Error(`[factcheck fixture] "${filePath}" has a non-array "judgements".`);
  }
  for (const [i, j] of judgements.entries()) {
    if (!(MATCH_CLASSES as readonly string[]).includes(j.classification)) {
      throw new Error(`[factcheck fixture] "${filePath}" judgements[${i}] has an invalid classification.`);
    }
  }
  return { responses: parsed.responses, judgements };
}

/** Replays recorded responses; an unrecorded query is the API's own empty answer, `{}`. */
export class FixtureFactCheckSearch implements FactCheckSearch {
  readonly name = 'fixture-factcheck';
  readonly #byQuery = new Map<string, unknown>();

  constructor(fixture: FactCheckFixtureFile) {
    for (const r of fixture.responses) this.#byQuery.set(r.query, r.response);
  }

  async search(request: FactCheckSearchRequest): Promise<unknown> {
    return this.#byQuery.get(request.query) ?? {};
  }
}

export interface FixtureKnownClaimMatcherOptions
  extends Omit<KnownClaimPipelineOptions, 'name' | 'search' | 'judge'> {
  fixturePath?: string;
  /** Defaults to a RecordedJudge over the fixture's own judgements. */
  judge?: SameAssertionJudge;
}

export class FixtureKnownClaimMatcher extends KnownClaimPipeline {
  constructor(opts: FixtureKnownClaimMatcherOptions) {
    const { fixturePath, judge, ...rest } = opts;
    const fixture = loadFactCheckFixture(fixturePath);
    super({
      ...rest,
      name: 'fixture-factcheck',
      search: new FixtureFactCheckSearch(fixture),
      judge: judge ?? new RecordedJudge(fixture.judgements),
    });
  }
}
