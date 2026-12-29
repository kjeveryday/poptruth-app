// ── Web-search evidence extraction ───────────────────────────────────────────
//
// extractWebSearchEvidence(), buildCitedSearchParams() and toLlmUsage() run against
// hand-built response messages shaped like the API's: no network.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import {
  FakeLlmClient,
  WEB_SEARCH_TOOL_TYPE,
  buildCitedSearchParams,
  extractStructuredData,
  extractWebSearchEvidence,
  toLlmUsage,
} from './client.ts';
import { SONNET_5 } from './models.ts';
import type { CitedSearchOptions } from './types.ts';

function message(content: unknown[]): Anthropic.Message {
  return { content, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } as unknown as Anthropic.Message;
}

const searchResult = (url: string, title: string, page_age: string | null = null) => ({
  type: 'web_search_result',
  url,
  title,
  page_age,
  encrypted_content: 'opaque',
});

describe('extractWebSearchEvidence', () => {
  test('collects results from every search block, de-duplicated by url', () => {
    const evidence = extractWebSearchEvidence(
      message([
        { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} },
        {
          type: 'web_search_tool_result',
          tool_use_id: 's1',
          content: [searchResult('https://a.gov/x', 'A', 'May 1, 2024'), searchResult('https://b.org/y', 'B')],
        },
        {
          type: 'web_search_tool_result',
          tool_use_id: 's2',
          content: [searchResult('https://a.gov/x', 'A again'), searchResult('https://c.com/z', 'C')],
        },
      ]),
    );
    assert.deepEqual(
      evidence.results.map((r) => r.url),
      ['https://a.gov/x', 'https://b.org/y', 'https://c.com/z'],
    );
    assert.equal(evidence.results[0]?.page_age, 'May 1, 2024');
    assert.equal(evidence.results[1]?.page_age, undefined);
  });

  test('a failed search (error object, not an array) contributes nothing and does not throw', () => {
    const evidence = extractWebSearchEvidence(
      message([
        { type: 'web_search_tool_result', tool_use_id: 's1', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } },
      ]),
    );
    assert.deepEqual(evidence, { results: [], citations: [] });
  });

  test('collects web_search_result_location citations from text blocks and ignores other citation kinds', () => {
    const evidence = extractWebSearchEvidence(
      message([
        {
          type: 'text',
          text: 'x',
          citations: [
            { type: 'web_search_result_location', url: 'https://a.gov/x', title: 'A', cited_text: 'rose 9.1 percent', encrypted_index: 'e' },
            { type: 'char_location', cited_text: 'ignored', document_index: 0 },
          ],
        },
        { type: 'text', text: 'no citations here' },
      ]),
    );
    assert.deepEqual(evidence.citations, [{ url: 'https://a.gov/x', title: 'A', cited_text: 'rose 9.1 percent' }]);
  });

  test('the response shape measured on 2026-10-13: one search, many text blocks, citations on some', () => {
    const evidence = extractWebSearchEvidence(
      message([
        { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'q' } },
        { type: 'web_search_tool_result', tool_use_id: 's1', content: [searchResult('https://a.gov/x', 'A'), searchResult('https://b.org/y', 'B')] },
        { type: 'text', text: 'The agency reported ' },
        {
          type: 'text',
          text: 'a rise',
          citations: [{ type: 'web_search_result_location', url: 'https://a.gov/x', title: 'A', cited_text: 'a rise of 9.1 percent', encrypted_index: 'e1' }],
        },
        { type: 'text', text: '. Separately, ' },
        {
          type: 'text',
          text: 'a decline',
          citations: [
            { type: 'web_search_result_location', url: 'https://a.gov/x', title: 'A', cited_text: 'followed by a decline', encrypted_index: 'e2' },
            { type: 'web_search_result_location', url: 'https://b.org/y', title: 'B', cited_text: 'prices eased in 2023', encrypted_index: 'e3' },
          ],
        },
      ]),
    );
    assert.equal(evidence.results.length, 2);
    assert.deepEqual(
      evidence.citations.map((c) => [c.url, c.cited_text]),
      [
        ['https://a.gov/x', 'a rise of 9.1 percent'],
        ['https://a.gov/x', 'followed by a decline'],
        ['https://b.org/y', 'prices eased in 2023'],
      ],
    );
  });
});

describe('extractStructuredData', () => {
  test('the first text block is what is parsed', () => {
    const data = extractStructuredData<{ ok: boolean }>(message([{ type: 'text', text: '{"ok":true}' }]));
    assert.equal(data.ok, true);
  });
});

// ── The cited-search request and usage ───────────────────────────────────────

describe('buildCitedSearchParams', () => {
  const options: CitedSearchOptions = {
    model: SONNET_5,
    effort: 'low',
    thinking: { type: 'disabled' },
    maxTokens: 600,
    messages: [{ role: 'user', content: 'find evidence' }],
    webSearch: { maxUses: 1, blockedDomains: ['bad.example'] },
  };

  test('uses the older search tool (the newer one yields no citations), with the blocklist and use cap', () => {
    const params = buildCitedSearchParams(options);
    assert.equal(WEB_SEARCH_TOOL_TYPE, 'web_search_20250305');
    assert.deepEqual(params.tools, [
      { type: 'web_search_20250305', name: 'web_search', max_uses: 1, blocked_domains: ['bad.example'] },
    ]);
  });

  test('is plain text: no output_config.format, effort set, thinking as given, small token cap', () => {
    const params = buildCitedSearchParams(options);
    assert.deepEqual(params.output_config, { effort: 'low' });
    assert.deepEqual(params.thinking, { type: 'disabled' });
    assert.equal(params.max_tokens, 600);
    assert.equal('temperature' in params, false);
  });
});

describe('toLlmUsage', () => {
  test('carries the web search count from server_tool_use', () => {
    const usage = toLlmUsage({
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 },
    } as unknown as Anthropic.Usage);
    assert.equal(usage.web_search_requests, 2);
    assert.equal('cache_read_input_tokens' in usage, false);
  });

  test('a call with no search tool has no web_search_requests', () => {
    const usage = toLlmUsage({ input_tokens: 1, output_tokens: 1, server_tool_use: null } as unknown as Anthropic.Usage);
    assert.equal('web_search_requests' in usage, false);
  });
});

describe('FakeLlmClient.citedSearch', () => {
  const call: CitedSearchOptions = {
    model: SONNET_5,
    effort: 'low',
    maxTokens: 100,
    messages: [{ role: 'user', content: 'q' }],
    webSearch: { maxUses: 1 },
  };

  test('returns the scripted evidence, counts one search by default, and records the call', async () => {
    const fake = new FakeLlmClient();
    fake.pushSearch({ type: 'success', evidence: { results: [], citations: [{ url: 'https://a.gov/x', cited_text: 't' }] } });
    const r = await fake.citedSearch(call);
    assert.equal(r.evidence.citations[0]?.cited_text, 't');
    assert.equal(r.usage.web_search_requests, 1);
    assert.equal(fake.searchCalls.length, 1);
    assert.equal(fake.callCount, 0, 'structuredComplete calls are counted separately');
  });

  test('throws a scripted error, and when nothing is queued', async () => {
    const fake = new FakeLlmClient();
    fake.pushSearch({ type: 'error', error: new Error('boom') });
    await assert.rejects(() => fake.citedSearch(call), /boom/);
    await assert.rejects(() => fake.citedSearch(call), /no scripted search response/);
  });
});
