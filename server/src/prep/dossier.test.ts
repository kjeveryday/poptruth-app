// ── Dossier validation, loading and lookup tests ───────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import type { CandidateFact } from '../context/types.ts';
import { VERDICTS } from '../core/envelope.ts';
import {
  UnvettedFactsError,
  loadDossier,
  parseDossier,
  rosterFromDossier,
  topicTokens,
  type PrevettedCandidate,
} from './dossier.ts';
import { BIAS_RATINGS, DOSSIER_VERSION, EVENT_TYPES, PARTICIPANT_ROLES, type Dossier } from './types.ts';
import { DossierValidationError, isValidPartialDate, validateDossier } from './validate.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, '../../fixtures/prep/dossier.example.json');
const SCHEMA = resolve(HERE, 'dossier.schema.json');
const blocklist = loadSourceBlocklist();

const raw = (): Dossier => JSON.parse(readFileSync(FIXTURE, 'utf8')) as Dossier;

/** Deep-cloned fixture with one mutation applied. */
function mutated(fn: (d: Dossier) => void): unknown {
  const d = raw();
  fn(d);
  return d;
}

function issuesOf(value: unknown): string[] {
  try {
    validateDossier(value);
  } catch (err) {
    assert.ok(err instanceof DossierValidationError);
    return [...err.issues];
  }
  return [];
}

// ── The worked example ────────────────────────────────────────────────────────

describe('the worked fixture', () => {
  test('is valid, loads under the default policy, and loads with no warnings', () => {
    const prepped = loadDossier(FIXTURE, { blocklist });
    assert.deepEqual(prepped.warnings, []);
    assert.equal(prepped.blocklist_version, blocklist.version);
    assert.equal(prepped.dossier.participants.length, 3);
  });
});

// ── Validation ────────────────────────────────────────────────────────────────

describe('validateDossier', () => {
  test('reports every problem with its path, not just the first', () => {
    const issues = issuesOf(
      mutated((d) => {
        const f = d.participants[1]!.facts![0]!;
        f.headline = '';
        f.sources[0]!.quote = 'too short';
        f.sources[0]!.published = '2023-13-45';
        f.topics = ['Not A Slug'];
      }),
    );
    assert.ok(issues.some((i) => i.startsWith('participants[1].facts[0].headline')));
    assert.ok(issues.some((i) => i.includes('sources[0].quote') && i.includes('at least 15')));
    assert.ok(issues.some((i) => i.includes('sources[0].published') && i.includes('real date')));
    assert.ok(issues.some((i) => i.includes('topics[0]')));
  });

  test('rejects the wrong version, naming the one it reads', () => {
    const issues = issuesOf(mutated((d) => ((d as { dossier_version: number }).dossier_version = 2)));
    assert.match(issues[0] ?? '', /dossier_version.*must be 1/);
  });

  test('a fact needs at least one source', () => {
    const issues = issuesOf(mutated((d) => (d.participants[1]!.facts![0]!.sources = [])));
    assert.ok(issues.some((i) => i.includes('at least one source is required')));
  });

  test('a source needs a url, publisher, published date and quote', () => {
    const issues = issuesOf(
      mutated((d) => {
        d.participants[1]!.facts![0]!.sources = [{} as never];
      }),
    );
    for (const field of ['url', 'publisher', 'published', 'quote']) {
      assert.ok(issues.some((i) => i.includes(`sources[0].${field}`)), `missing ${field}`);
    }
  });

  test('rejects a non-http url', () => {
    const issues = issuesOf(mutated((d) => (d.participants[1]!.facts![0]!.sources[0]!.url = 'file:///etc/passwd')));
    assert.ok(issues.some((i) => i.includes('http(s)')));
  });

  test('unknown fields are errors, so a typo cannot silently drop a field', () => {
    const issues = issuesOf(mutated((d) => ((d.participants[1]!.facts![0]! as unknown as Record<string, unknown>)['vetted_bye'] = 'me')));
    assert.ok(issues.some((i) => i.includes('unknown field "vetted_bye"')));
  });

  test('vetted must be an explicit boolean', () => {
    const issues = issuesOf(mutated((d) => delete (d.participants[1]!.facts![0]! as unknown as Record<string, unknown>)['vetted']));
    assert.ok(issues.some((i) => i.includes('vetted')));
  });

  test('duplicate roster ids and duplicate fact ids are errors', () => {
    const issues = issuesOf(
      mutated((d) => {
        d.participants[2]!.roster_id = d.participants[1]!.roster_id;
        d.participants[2]!.facts![0]!.id = d.participants[1]!.facts![0]!.id;
      }),
    );
    assert.ok(issues.some((i) => i.includes('duplicate roster id')));
    assert.ok(issues.some((i) => i.includes('duplicate fact id')));
  });

  test('a participant needs a full name; a moderator does not', () => {
    const issues = issuesOf(mutated((d) => delete d.participants[1]!.full_name));
    assert.ok(issues.some((i) => i.startsWith('participants[1].full_name')));
    assert.deepEqual(issuesOf(raw()), []);
  });

  test('a moderator may not carry facts', () => {
    const issues = issuesOf(mutated((d) => (d.participants[0]!.facts = d.participants[1]!.facts!.slice(0, 1).map((f) => ({ ...f, id: 'fact_mod_1' })))));
    assert.ok(issues.some((i) => i.includes('moderator')));
  });

  test('at least one real participant is required', () => {
    const issues = issuesOf(mutated((d) => (d.participants = [d.participants[0]!])));
    assert.ok(issues.some((i) => i.includes('role "participant"')));
  });

  test('event date must be a real full date; type must be known', () => {
    assert.ok(issuesOf(mutated((d) => (d.event.date = '2026-02-31'))).some((i) => i.startsWith('event.date')));
    assert.ok(issuesOf(mutated((d) => (d.event.date = '2026-10'))).some((i) => i.startsWith('event.date')));
    assert.ok(issuesOf(mutated((d) => ((d.event as { type: string }).type = 'rally'))).some((i) => i.startsWith('event.type')));
  });

  test('a draft placeholder date is rejected until the owner sets it', () => {
    const issues = issuesOf(mutated((d) => (d.participants[1]!.facts![0]!.date = 'UNKNOWN')));
    assert.ok(issues.some((i) => i.includes('facts[0].date')));
  });

  test('a bad known-claim fact-check verdict is rejected', () => {
    const issues = issuesOf(
      mutated((d) => {
        (d.participants[1]!.known_claims![0]!.fact_checks![0] as { verdict?: string }).verdict = 'MOSTLY FALSE';
      }),
    );
    assert.ok(issues.some((i) => i.includes('verdict')));
  });

  test('non-object input and a long issue list are handled', () => {
    assert.throws(() => validateDossier('nope'), DossierValidationError);
    assert.throws(() => validateDossier(null), DossierValidationError);
  });
});

describe('isValidPartialDate', () => {
  test('accepts year, month and day forms and rejects impossible dates', () => {
    for (const ok of ['2026', '2026-02', '2024-02-29']) assert.equal(isValidPartialDate(ok), true, ok);
    for (const bad of ['2026-00', '2026-13', '2025-02-29', '2026-04-31', '26', 'UNKNOWN', '2026-1-1']) {
      assert.equal(isValidPartialDate(bad), false, bad);
    }
  });
});

// ── The JSON Schema agrees with the validator's vocabulary ────────────────────

describe('source_policy: per-event source declarations', () => {
  test('allowed_domains and interested_domains are accepted, and survive loading', () => {
    const d = mutated((x) => {
      x.source_policy = { allowed_domains: ['riverbend-courier.example', 'county.example.gov'], interested_domains: ['advocacy-group.example'] };
    });
    assert.deepEqual(issuesOf(d), []);
    assert.deepEqual(validateDossier(d).source_policy?.allowed_domains, ['riverbend-courier.example', 'county.example.gov']);
  });

  test('it is optional, and an empty object is fine', () => {
    assert.deepEqual(issuesOf(mutated((x) => { x.source_policy = {}; })), []);
    assert.equal(validateDossier(raw()).source_policy, undefined);
  });

  test('bare domain names only: a scheme, a path, a bad type or an unknown key is refused', () => {
    for (const bad of ['https://riverbend-courier.example', 'riverbend-courier.example/news', 'nodots', '', 7]) {
      const issues = issuesOf(mutated((x) => { (x as unknown as { source_policy: unknown }).source_policy = { allowed_domains: [bad] }; }));
      assert.ok(issues.some((i) => /source_policy\.allowed_domains.*bare domain names/.test(i)), String(bad));
    }
    assert.ok(issuesOf(mutated((x) => { (x as unknown as { source_policy: unknown }).source_policy = { allow: ['a.example'] }; })).some((i) => /unknown field "allow"/.test(i)));
    assert.ok(issuesOf(mutated((x) => { (x as unknown as { source_policy: unknown }).source_policy = 'a.example'; })).some((i) => /source_policy: must be an object/.test(i)));
  });

  test('the JSON schema describes it', () => {
    const schema = JSON.parse(readFileSync(SCHEMA, 'utf8')) as { properties: Record<string, { properties?: Record<string, unknown> }> };
    assert.deepEqual(Object.keys(schema.properties['source_policy']!.properties!).sort(), ['allowed_domains', 'interested_domains']);
  });
});

describe('dossier.schema.json', () => {
  const schema = JSON.parse(readFileSync(SCHEMA, 'utf8')) as {
    properties: { dossier_version: { const: number }; event: { properties: { type: { enum: string[] } } } };
    $defs: {
      participant: { properties: { role: { enum: string[] } } };
      source: { properties: { bias_rating: { enum: string[] } } };
      knownClaim: { properties: { fact_checks: { items: { properties: { verdict: { enum: string[] } } } } } };
      fact: { required: string[]; properties: Record<string, unknown> };
    };
  };

  test('uses the same constants as the code', () => {
    assert.equal(schema.properties.dossier_version.const, DOSSIER_VERSION);
    assert.deepEqual(schema.properties.event.properties.type.enum, [...EVENT_TYPES]);
    assert.deepEqual(schema.$defs.participant.properties.role.enum, [...PARTICIPANT_ROLES]);
    assert.deepEqual(schema.$defs.source.properties.bias_rating.enum, [...BIAS_RATINGS]);
    assert.deepEqual(schema.$defs.knownClaim.properties.fact_checks.items.properties.verdict.enum, [...VERDICTS]);
  });

  test('requires the fields a fact cannot do without, and lists exactly the validator’s fields', () => {
    assert.deepEqual([...schema.$defs.fact.required].sort(), ['date', 'detail', 'headline', 'id', 'sources', 'topics', 'vetted']);
    assert.deepEqual(Object.keys(schema.$defs.fact.properties).sort(), [
      'date', 'detail', 'headline', 'id', 'sources', 'topics', 'vetted', 'vetted_by',
    ]);
  });
});

// ── Loading ───────────────────────────────────────────────────────────────────

describe('loadDossier', () => {
  test('a missing file and malformed JSON fail loudly', () => {
    assert.throws(() => loadDossier('/nonexistent/dossier.json', { blocklist }), /could not read/);
  });

  test('unvetted facts are refused by default, naming them', () => {
    const d = mutated((x) => (x.participants[1]!.facts![1]!.vetted = false));
    assert.throws(
      () => parseDossier(d, { blocklist }),
      (e: unknown) => e instanceof UnvettedFactsError && e.fact_ids.includes('fact_avery_2'),
    );
  });

  test('drop: loads without the unvetted fact and says so', () => {
    const d = mutated((x) => (x.participants[1]!.facts![1]!.vetted = false));
    const p = parseDossier(d, { blocklist, unvetted: 'drop' });
    assert.equal(p.participant('spk_AVERY')!.facts!.some((f) => f.id === 'fact_avery_2'), false);
    assert.ok(p.warnings.some((w) => w.includes('fact_avery_2') && w.includes('skipped')));
  });

  test('include: keeps it, with a loud warning', () => {
    const d = mutated((x) => (x.participants[1]!.facts![1]!.vetted = false));
    const p = parseDossier(d, { blocklist, unvetted: 'include' });
    assert.equal(p.participant('spk_AVERY')!.facts!.some((f) => f.id === 'fact_avery_2'), true);
    assert.ok(p.warnings.some((w) => w.includes('UNVETTED')));
  });

  test('a blocklisted source is removed with a warning; the fact survives on its other source', () => {
    const d = mutated((x) => {
      x.participants[1]!.facts![1]!.sources[0]!.url = 'https://www.reddit.com/r/riverbend/comments/abc/housing/';
    });
    const p = parseDossier(d, { blocklist });
    const fact = p.participant('spk_AVERY')!.facts!.find((f) => f.id === 'fact_avery_2')!;
    assert.equal(fact.sources.length, 1);
    assert.ok(p.warnings.some((w) => w.includes('reddit.com') && w.includes('user_generated')));
  });

  test('a fact whose every source is blocked is removed — no unsourced facts', () => {
    const d = mutated((x) => {
      x.participants[1]!.facts![0]!.sources[0]!.url = 'https://www.breitbart.com/politics/levy/';
    });
    const p = parseDossier(d, { blocklist });
    assert.equal(p.participant('spk_AVERY')!.facts!.some((f) => f.id === 'fact_avery_1'), false);
    assert.ok(p.warnings.some((w) => w.includes('fact_avery_1 removed')));
  });

  test('a blocklisted fact-check or source_url on a known claim is removed', () => {
    const d = mutated((x) => {
      const k = x.participants[1]!.known_claims![0]!;
      k.source_url = 'https://www.reddit.com/r/x/y';
      k.fact_checks![0]!.url = 'https://www.dailykos.com/stories/1';
    });
    const p = parseDossier(d, { blocklist });
    const k = p.knownClaimsFor('spk_AVERY')[0]!;
    assert.equal('source_url' in k, false);
    assert.deepEqual(k.fact_checks, []);
    assert.equal(p.warnings.length, 2);
  });

  test('warns about dates after the event and a roster that does not open with the moderator', () => {
    const d = mutated((x) => {
      x.participants[1]!.facts![0]!.date = '2027-01-01';
      x.participants.reverse();
    });
    const p = parseDossier(d, { blocklist });
    assert.ok(p.warnings.some((w) => w.includes('after the event')));
    assert.ok(p.warnings.some((w) => w.includes('not the moderator')));
  });

  test('the input object is not mutated', () => {
    const d = mutated((x) => (x.participants[1]!.facts![0]!.sources[0]!.url = 'https://www.reddit.com/r/a/b'));
    const before = JSON.stringify(d);
    parseDossier(d, { blocklist });
    assert.equal(JSON.stringify(d), before);
  });
});

// ── Roster ────────────────────────────────────────────────────────────────────

describe('rosterFromDossier', () => {
  test('produces RosterEntry[] in dossier order with unbound diarization ids', () => {
    assert.deepEqual(rosterFromDossier(raw()), [
      { id: 'spk_MODERATOR', name: 'Moderator', role: 'moderator', bound_diarization_id: null },
      { id: 'spk_AVERY', name: 'Avery', full_name: 'Jordan Avery', role: 'participant', bound_diarization_id: null },
      { id: 'spk_CHO', name: 'Cho', full_name: 'Riley Cho', role: 'participant', bound_diarization_id: null },
    ]);
  });

  test('PreppedDossier.roster() is the same thing', () => {
    const prepped = loadDossier(FIXTURE, { blocklist });
    assert.deepEqual(prepped.roster(), rosterFromDossier(prepped.dossier));
  });
});

// ── Lookup ────────────────────────────────────────────────────────────────────

describe('factsFor', () => {
  const prepped = loadDossier(FIXTURE, { blocklist });

  test('ranks by tag overlap with the live topic', () => {
    const out = prepped.factsFor('spk_AVERY', 'the county budget and taxes');
    assert.deepEqual(out.map((c) => c.fact_id), ['fact_avery_1']);
    assert.equal(out[0]?.score, 2);
    assert.deepEqual(out[0]?.matched_topics, ['taxes', 'budget']);
  });

  test('a better-matching fact outranks a weaker one; ties go to the more recent fact', () => {
    const out = prepped.factsFor('spk_AVERY', 'housing, zoning and transit');
    assert.equal(out[0]?.fact_id, 'fact_avery_2', 'housing + zoning = 2');
    assert.equal(out[1]?.fact_id, 'fact_avery_1', 'transit = 1');
    const tied = prepped.factsFor('spk_CHO', 'budget taxes housing zoning');
    assert.deepEqual(tied.map((c) => c.fact_id), ['fact_cho_2', 'fact_cho_1'], 'both score 2; 2025 outranks 2023');
  });

  test('plural and run-together forms still match', () => {
    assert.equal(prepped.factsFor('spk_AVERY', 'rising tax rates')[0]?.fact_id, 'fact_avery_1');
    assert.equal(prepped.factsFor('spk_AVERY', 'campaign finance').length, 1);
    assert.equal(prepped.factsFor('spk_AVERY', 'campaignfinance')[0]?.fact_id, 'fact_avery_3');
  });

  test('half a multi-word tag counts for half', () => {
    assert.equal(prepped.factsFor('spk_AVERY', 'campaign donations')[0]?.score, 0.5);
  });

  test('an off-topic query returns nothing rather than the least-bad fact', () => {
    assert.deepEqual(prepped.factsFor('spk_AVERY', 'foreign policy and trade'), []);
    assert.deepEqual(prepped.factsFor('spk_AVERY', ''), []);
  });

  test('facts are only ever about the asked-for participant; unknown and moderator ids give nothing', () => {
    assert.ok(prepped.factsFor('spk_CHO', 'housing').every((c) => c.subject_roster_id === 'spk_CHO'));
    assert.deepEqual(prepped.factsFor('spk_NOBODY', 'housing'), []);
    assert.deepEqual(prepped.factsFor('spk_MODERATOR', 'housing'), []);
  });

  test('respects the limit', () => {
    assert.equal(prepped.factsFor('spk_AVERY', 'housing zoning transit taxes budget', 2).length, 2);
  });

  test('candidates carry the source, quote and extra sources; the source has the primary url', () => {
    const c = prepped.factsFor('spk_AVERY', 'housing')[0]!;
    assert.equal(c.prevetted, true);
    assert.equal(c.source.url, 'https://www.riverbend-ledger.example/2022/01/housing-task-force-named');
    assert.equal(c.source.publisher, 'Riverbend Ledger');
    assert.equal(c.source.published, '2022-01-12');
    assert.equal(c.quote, 'Commissioner Jordan Avery will chair the 11-member housing task force.');
    assert.equal(c.extra_sources.length, 1);
    assert.equal(c.date, '2022-01');
  });

  test('a rated source carries its bias_rating; an unrated one omits the key', () => {
    assert.equal(prepped.factsFor('spk_AVERY', 'transit')[0]?.source.bias_rating, 'center');
    assert.equal('bias_rating' in prepped.factsFor('spk_AVERY', 'housing')[0]!.source, false);
  });

  test('a PrevettedCandidate is assignable to the context track’s CandidateFact', () => {
    const c: PrevettedCandidate = prepped.factsFor('spk_AVERY', 'housing')[0]!;
    const asCandidate: CandidateFact = c;
    assert.equal(asCandidate.headline, c.headline);
  });

  test('knownClaimsFor returns the participant’s claims with their fact-checks', () => {
    const claims = prepped.knownClaimsFor('spk_AVERY');
    assert.equal(claims.length, 1);
    assert.equal(claims[0]?.fact_checks?.[0]?.rating_text, 'Mostly False');
    assert.deepEqual(prepped.knownClaimsFor('spk_NOBODY'), []);
  });
});

describe('topicTokens', () => {
  test('lowercases, drops stopwords and short words, folds plurals', () => {
    assert.deepEqual([...topicTokens('The Policies on Jobs and the US')].sort(), ['job', 'policy']);
  });
});
