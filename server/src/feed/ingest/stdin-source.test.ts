import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { StdinPcmSource } from './stdin-source.ts';

function events() {
  const got: Buffer[] = [];
  let ended = 0;
  return {
    got,
    ended: () => ended,
    sink: {
      audio: (b: Buffer) => void got.push(b), ended: () => void ended++, error: (e: Error) => { throw e; },
      degraded: () => {}, restored: () => {}, exhausted: () => {},
    },
  };
}
const settle = (): Promise<void> => new Promise((r) => setImmediate(() => setImmediate(r)));

test('stdin source: samples split across chunks are kept whole, and the end of the pipe ends the media once', async () => {
  const pipe = new PassThrough();
  const e = events();
  await new StdinPcmSource(pipe).start(e.sink);
  pipe.write(Buffer.from([1, 2, 3]));
  await settle();
  pipe.write(Buffer.from([4, 5, 6]));
  pipe.end();
  await settle();
  assert.deepEqual([...Buffer.concat(e.got)], [1, 2, 3, 4, 5, 6]);
  assert.ok(e.got.every((b) => b.length % 2 === 0));
  assert.equal(e.ended(), 1);
});

test('stdin source: stopping is not the media ending', async () => {
  const pipe = new PassThrough();
  const e = events();
  const s = new StdinPcmSource(pipe);
  await s.start(e.sink);
  await s.stop();
  await settle();
  assert.equal(e.ended(), 0);
});
