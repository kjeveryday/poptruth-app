import { test } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';

import { createOverlayServer, type ServerComposerSource } from './server.ts';
import type { AirTimingStats } from './air-timing.ts';

const STATS: AirTimingStats = {
  delay_s: 45,
  lead_in_s: 0,
  pending_cards: 2,
  pending_total: 5,
  cards_held: 9,
  cards_on_time: 7,
  cards_late: 0,
  max_late_s: 0,
  cancelled: 1,
  other_late: 0,
  future_anchors: 0,
};

function fetchText(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (d: Buffer) => (body += d.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

function composer(withStats: boolean): ServerComposerSource {
  return {
    onMessage: () => () => {},
    getReconcileState: () => ({
      session_id: 's',
      layout: 'solo',
      cards: [],
      killed_regions: [],
      scoreboard: null,
      poll: { phase: 'cleared' },
    }),
    ...(withStats ? { airTimingStats: () => STATS } : {}),
  };
}

test('/air-timing serves the composer\'s counters as JSON so the operator can see whether the delay is long enough', async () => {
  const server = await createOverlayServer(composer(true), { publicDir: '/nonexistent' });
  try {
    const res = await fetchText(server.port, '/air-timing');
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), STATS);
  } finally {
    await server.close();
  }
});

test('/air-timing is just another missing file when the composer has no air timing', async () => {
  const server = await createOverlayServer(composer(false), { publicDir: '/nonexistent' });
  try {
    assert.equal((await fetchText(server.port, '/air-timing')).status, 404);
  } finally {
    await server.close();
  }
});
