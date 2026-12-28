// Downloads over a connection that breaks: a real HTTP server that hangs up in the middle.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { Unreachable, loadFile, steadyFetch } from '../src/steady-fetch.ts';

const FILE = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) % 251);
const browser = { onLine: true };
Object.defineProperty(globalThis, 'navigator', { value: browser });

/** Serves with this function, and remembers which parts were asked for. */
async function serve(t: TestContext, answer: (request: IncomingMessage, response: ServerResponse, visit: number) => void) {
  const ranges: (string | undefined)[] = [];
  const signs: boolean[] = [];
  const server = createServer((request, response) => {
    ranges.push(request.headers.range);
    answer(request, response, ranges.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const load = async () => new Uint8Array(await loadFile(url, (trouble) => signs.push(trouble), 1));
  return { ranges, signs, load, url };
}

/** Sends the file, or the rest of it, up to `end`, and then hangs up. */
function send(request: IncomingMessage, response: ServerResponse, end = FILE.length): void {
  const start = Number(/\d+/.exec(request.headers.range ?? '')?.[0] ?? 0);
  const range = { 'Content-Range': `bytes ${start}-${FILE.length - 1}/${FILE.length}` };
  response.writeHead(start ? 206 : 200, { 'Content-Length': FILE.length - start, ...(start && range) });
  if (end === FILE.length) response.end(FILE.subarray(start));
  else response.write(FILE.subarray(start, end), () => setTimeout(() => response.destroy(), 20));
}

test('a download goes on where the connection broke off', async (t) => {
  const { ranges, signs, load } = await serve(t, (request, response, visit) => {
    if (visit === 3) return void response.destroy(); // the first attempt to go on fails as well
    if (visit === 4) return void response.writeHead(503).end();
    send(request, response, visit === 1 ? 100_000 : visit === 2 ? 200_000 : undefined);
  });
  assert.deepEqual(await load(), FILE);
  assert.deepEqual(ranges, [undefined, 'bytes=100000-', 'bytes=200000-', 'bytes=200000-', 'bytes=200000-']);
  assert.equal(signs[0], false);
  assert.ok(signs.includes(true), 'the page hears about the trouble');
});

test('a server that cannot be reached at first gets another chance, but not for ever', async (t) => {
  const late = await serve(t, (request, response, visit) => (visit < 3 ? response.destroy() : send(request, response)));
  assert.deepEqual(await late.load(), FILE);
  const never = await serve(t, (_, response) => void response.destroy());
  await assert.rejects(never.load(), Unreachable);
  assert.equal(never.ranges.length, 5);
});

test('answers without any of the file do not count as progress', async (t) => {
  const { ranges, load } = await serve(t, (request, response, visit) => {
    if (visit === 1) return send(request, response, 100_000);
    response.writeHead(206, { 'Content-Range': `bytes 100000-${FILE.length - 1}/${FILE.length}`, 'Content-Length': 200_000 });
    response.flushHeaders();
    setTimeout(() => response.destroy(), 5);
  });
  await assert.rejects(load(), Unreachable);
  assert.equal(ranges.length, 5);
});

test('a phone without any network waits until it is back', async (t) => {
  const { ranges, load } = await serve(t, (request, response, visit) => {
    if (visit === 1) {
      browser.onLine = false;
      setTimeout(() => (browser.onLine = true), 80);
    }
    send(request, response, visit === 1 ? 100_000 : undefined);
  });
  assert.deepEqual(await load(), FILE);
  assert.equal(ranges.length, 2, 'without using up its attempts');
});

test('if the rest of a file is not to be had, what came before is skipped', async (t) => {
  const ignorant = await serve(t, (request, response, visit) => {
    delete request.headers.range; // always sends everything
    send(request, response, visit === 1 ? 100_000 : undefined);
  });
  assert.deepEqual(await ignorant.load(), FILE);

  // The server compresses it, and its ranges are parts of the compressed file or of the other one.
  const packed = gzipSync(FILE);
  for (const length of [{ 'Content-Length': packed.length }, {}]) {
    const compressing = await serve(t, (request, response, visit) => {
      if (request.headers.range) return void response.writeHead(206, { 'Content-Range': `bytes 5-9/${FILE.length}` }).end('wrong');
      response.writeHead(200, { ...length, 'Content-Encoding': 'gzip' });
      if (visit > 1) response.end(packed);
      else response.write(packed.subarray(0, packed.length / 2), () => setTimeout(() => response.destroy(), 20));
    });
    assert.deepEqual(await compressing.load(), FILE);
  }
});

test('other answers are passed on as they are', async (t) => {
  const { ranges, url } = await serve(t, (_, response) => void response.writeHead(404).end('no such file'));
  const response = await steadyFetch(url);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'no such file');
  assert.equal(ranges.length, 1);
  await assert.rejects(loadFile(url), /404/);
});
