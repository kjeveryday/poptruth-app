// ── build-dossier command tests ────────────────────────────────────────────────
//
// The command is exercised end to end with injected io, retriever, pages and model.
// The spend guarantees are the point: without --live nothing is constructed; with --live
// and no --yes nothing runs.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FakeLlmClient } from '../llm/index.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import { parseDossier } from './dossier.ts';
import { DEFAULT_OUT, DEFAULT_TOPICS, parseCommand, runBuildDossier, type CliDeps, type LiveKit } from './cli.ts';
import type { Dossier } from './types.ts';

const BASE = [
  '--event-title', 'Example Debate',
  '--event-date', '2026-10-20',
  '--moderator', 'Moderator',
  '--participant', 'Jordan Avery:Avery',
  '--participant', 'Riley Cho',
];

function harness(existing: string[] = [], liveKit?: LiveKit) {
  const out: string[] = [];
  const err: string[] = [];
  const files = new Map<string, string>();
  const built = { live: 0 };
  const deps: CliDeps = {
    io: {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      exists: (p) => existing.includes(p) || files.has(p),
      write: (p, t) => void files.set(p, t),
      now: () => new Date('2026-10-13T12:00:00Z'),
    },
    ...(liveKit !== undefined
      ? {
          makeLive: () => {
            built.live++;
            return liveKit;
          },
        }
      : {}),
  };
  return { deps, out, err, files, built };
}

function liveKit(llm = new FakeLlmClient([])): LiveKit & { retrieveCalls: number; fetchCalls: number } {
  const kit = {
    retrieveCalls: 0,
    fetchCalls: 0,
    retrieverName: 'serper' as const,
    llm,
    retriever: {
      name: 'fake',
      async retrieve() {
        kit.retrieveCalls++;
        return { sources: [{ url: 'https://records.example/a', publisher: 'Records', published: '2023-08-29' }], empty: false };
      },
    },
    pages: {
      async fetchText() {
        kit.fetchCalls++;
        return 'Jordan Avery voted yes on Ordinance 23-14 on August 15, 2023.';
      },
    },
  };
  return kit;
}

describe('parseCommand', () => {
  test('builds the roster moderator-first with derived ids and short names', () => {
    const cmd = parseCommand([...BASE.slice(0, 4), '--participant', 'Riley Cho', '--moderator', 'Moderator', '--participant', 'Jordan Avery:Avery']);
    assert.ok(cmd !== 'help');
    assert.deepEqual(cmd.roster.map((r) => [r.roster_id, r.name, r.role]), [
      ['spk_MODERATOR', 'Moderator', 'moderator'],
      ['spk_CHO', 'Cho', 'participant'],
      ['spk_AVERY', 'Avery', 'participant'],
    ]);
    assert.equal(cmd.roster[2]?.full_name, 'Jordan Avery');
  });

  test('defaults: debate, the default topics, the default output, 3 pages, no live', () => {
    const cmd = parseCommand(BASE);
    assert.ok(cmd !== 'help');
    assert.equal(cmd.event.type, 'debate');
    assert.deepEqual(cmd.topics, [...DEFAULT_TOPICS]);
    assert.equal(cmd.out, DEFAULT_OUT);
    assert.equal(cmd.pages, 3);
    assert.equal(cmd.live, false);
  });

  test('usage errors are specific', () => {
    assert.throws(() => parseCommand(['--event-date', '2026-10-20', '--participant', 'A B']), /--event-title is required/);
    assert.throws(() => parseCommand(['--event-title', 't', '--event-date', '2026-10-20']), /at least one --participant/);
    assert.throws(() => parseCommand([...BASE, '--event-type', 'rally']), /--event-type/);
    assert.throws(() => parseCommand([...BASE, '--yes']), /--yes only means something with --live/);
    assert.throws(() => parseCommand([...BASE, '--pages', '99']), /--pages/);
    assert.throws(() => parseCommand([...BASE, '--bogus']), /bogus/);
    assert.throws(() => parseCommand([...BASE, '--participant', 'Pat Avery:Avery']), /both be spk_AVERY/);
  });

  test('--help short-circuits', () => {
    assert.equal(parseCommand(['--help']), 'help');
  });
});

describe('runBuildDossier — default mode writes a scaffold and spends nothing', () => {
  test('writes a valid, factless scaffold; never builds the live kit', async () => {
    const h = harness([], liveKit());
    const code = await runBuildDossier(BASE, h.deps);
    assert.equal(code, 0);
    assert.equal(h.built.live, 0);

    const dossier = JSON.parse(h.files.get(DEFAULT_OUT)!) as Dossier;
    assert.equal(dossier.participants.length, 3);
    assert.equal(dossier.participants[0]?.role, 'moderator');
    assert.deepEqual(dossier.participants[1]?.facts, []);
    assert.equal('draft' in dossier, false);
    // And the scaffold is a legal starting point for hand-writing.
    parseDossier(dossier, { blocklist: loadSourceBlocklist() });
    assert.match(h.out.join(''), /scaffold/);
  });

  test('refuses to overwrite without --force', async () => {
    const h = harness([DEFAULT_OUT]);
    assert.equal(await runBuildDossier(BASE, h.deps), 2);
    assert.match(h.err.join(''), /already exists/);
    assert.equal(h.files.size, 0);
    assert.equal(await runBuildDossier([...BASE, '--force'], h.deps), 0);
    assert.equal(h.files.size, 1);
  });

  test('a bad event date is caught before anything is written', async () => {
    const h = harness();
    const code = await runBuildDossier([...BASE.slice(0, 2), '--event-date', '2026-02-31', ...BASE.slice(4)], h.deps);
    assert.equal(code, 2);
    assert.match(h.err.join(''), /event\.date/);
    assert.equal(h.files.size, 0);
  });

  test('--help prints usage and exits 0', async () => {
    const h = harness();
    assert.equal(await runBuildDossier(['--help'], h.deps), 0);
    assert.match(h.out.join(''), /Usage: build-dossier/);
  });
});

describe('runBuildDossier --live', () => {
  test('without --yes: prints the estimate, runs nothing, writes nothing', async () => {
    const kit = liveKit();
    const h = harness([], kit);
    const code = await runBuildDossier([...BASE, '--live'], h.deps);
    assert.equal(code, 0);
    assert.equal(kit.retrieveCalls, 0);
    assert.equal(kit.fetchCalls, 0);
    assert.equal(kit.llm instanceof FakeLlmClient && kit.llm.callCount, 0);
    assert.equal(h.files.size, 0);
    const text = h.out.join('');
    assert.match(text, /2 participant\(s\) x 5 topic\(s\)/);
    assert.match(text, /searches:\s+10/);
    assert.match(text, /Sonnet 5 calls: up to 10/);
    assert.match(text, /Nothing was run/);
  });

  test('--live with no way to build the kit (missing key) fails with the reason, exit 1', async () => {
    const h = harness();
    h.deps.makeLive = () => {
      throw new Error('--live needs ANTHROPIC_API_KEY');
    };
    assert.equal(await runBuildDossier([...BASE, '--live', '--yes'], h.deps), 1);
    assert.match(h.err.join(''), /ANTHROPIC_API_KEY/);
    assert.equal(h.files.size, 0);
  });

  test('--live --yes runs the flow and writes an unvetted draft the loader refuses', async () => {
    const fact = {
      page: 0,
      headline: 'Voted for Ordinance 23-14',
      detail: 'The candidate voted yes on Ordinance 23-14 in August 2023.',
      quote: 'voted yes on Ordinance 23-14 on August 15, 2023',
      date: '2023-08-15',
      source_published: '',
      topics: ['transit'],
    };
    const llm = new FakeLlmClient([
      { type: 'success', data: { facts: [fact] } },
      { type: 'success', data: { facts: [fact] } },
    ]);
    const kit = liveKit(llm);
    const h = harness([], kit);

    const code = await runBuildDossier([...BASE, '--live', '--yes', '--topics', 'transit'], h.deps);

    assert.equal(code, 0);
    // Two participants x one topic.
    assert.equal(kit.retrieveCalls, 2);
    assert.equal(llm.callCount, 2);

    const draft = JSON.parse(h.files.get(DEFAULT_OUT)!) as Dossier;
    assert.equal(draft.draft?.live, true);
    const facts = draft.participants.flatMap((p) => p.facts ?? []);
    assert.deepEqual(facts.map((f) => f.id), ['fact_avery_1', 'fact_cho_1']);
    assert.equal(facts.every((f) => f.vetted === false), true);
    assert.throws(() => parseDossier(draft, { blocklist: loadSourceBlocklist() }), /unvetted/);
    assert.match(h.out.join(''), /"vetted": false/);
  });
});
