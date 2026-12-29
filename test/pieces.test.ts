// The download of Cohere's model in pieces: a real HTTP server, and a browser's cache that is only pretended.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { LargeFiles, type LargeFile } from '../src/speech/pieces.ts';
import { Unreachable } from '../src/steady-fetch.ts';

Object.defineProperty(globalThis, 'navigator', { value: { onLine: true } });
console.warn = () => {};

/** The library that reads the files in the app. It has to copy each part before it asks for the next one. */
const library = '../node_modules/@huggingface/transformers/src/utils/hub/utils.js';
const { readResponse } = (await import(library)) as {
  readResponse(response: Response, onProgress: () => void): Promise<Uint8Array>;
};

const MB = 2 ** 20;
const contents = (length: number, seed: number) => Uint8Array.from({ length }, (_, i) => (i * seed + (i >> 12)) % 251);
const FILES: Record<string, Uint8Array> = {
  '/small/encoder': contents(19 * MB + 5, 31),
  '/small/decoder': contents(3 * MB, 17),
  '/large/encoder': contents(21 * MB, 7),
  '/large/decoder': contents(8 * MB, 5),
};

/** `ends` says after how many bytes of a file the server hangs up. If that is none at all, there is no such file. */
async function serve(t: TestContext, ends: Record<string, number> = {}) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url!;
    const from = Number(/\d+/.exec(request.headers.range ?? '')?.[0] ?? 0);
    requests.push(from ? `${path} from ${from}` : path);
    const file = FILES[path]!;
    const end = ends[path] ?? file.length;
    if (!end) return void response.writeHead(404).end();
    if (from >= end) return void response.destroy();
    const range = { 'Content-Range': `bytes ${from}-${file.length - 1}/${file.length}` };
    response.writeHead(from ? 206 : 200, { 'Content-Length': file.length - from, ...(from && range) });
    if (end === file.length) response.end(file.subarray(from));
    else response.write(file.subarray(from, end), () => setTimeout(() => response.destroy(), 20));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const version = (name: string): LargeFile[] =>
    [`/${name}/encoder`, `/${name}/decoder`].map((path) => ({ url: origin + path, bytes: FILES[path]!.length }));
  return { requests, ends, small: version('small'), large: version('large') };
}

class FakeCache {
  entries = new Map<string, Uint8Array<ArrayBuffer>>();
  space = Infinity;
  async put(url: string, response: Response) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    const used = [...this.entries.values()].reduce((sum, { length }) => sum + length, 0);
    if (used + bytes.length > this.space) throw new DOMException('full', 'QuotaExceededError');
    this.entries.set(url, bytes);
  }
  match = async (url: string) => (this.entries.has(url) ? new Response(this.entries.get(url)) : undefined);
  keys = async () => [...this.entries.keys()].map((url) => ({ url }));
  delete = async (url: string) => this.entries.delete(url);
  /** Which files it has something of. */
  get names() {
    return [...new Set([...this.entries.keys()].map((url) => new URL(url).pathname))].sort();
  }
}

function open(cache?: FakeCache) {
  const progress: number[] = [];
  let total = 0;
  const onProgress = (loaded: number, all: number) => {
    progress.push(loaded);
    total = all;
  };
  const files = new LargeFiles(cache as unknown as Cache | undefined, onProgress, 1);
  /** All files as they should be, and everybody saw how much had arrived. */
  async function isRight(version: LargeFile[]) {
    for (const file of version) {
      const read = await readResponse(files.open(file), () => {});
      assert.ok(Buffer.from(FILES[new URL(file.url).pathname]!).equals(read), file.url);
    }
    assert.equal(progress.at(-1), total);
    assert.equal(total, version.reduce((sum, { bytes }) => sum + bytes, 0));
  }
  return { files, progress, isRight };
}

test('the browser keeps the model in pieces, so it is only downloaded once', async (t) => {
  const { requests, small, large } = await serve(t);
  const cache = new FakeCache();
  const first = open(cache);
  assert.equal(await first.files.keepFirst([small, large]), 0);
  await first.isRight(small);
  assert.ok(first.progress.length > 5, 'the page can show how far it is');
  assert.deepEqual(first.progress, first.progress.toSorted((a, b) => a - b));
  assert.deepEqual([...cache.entries.values()].map(({ length }) => length).sort(), [3 * MB, 3 * MB + 5, 8 * MB, 8 * MB]);

  const later = open(cache);
  assert.equal(await later.files.keepFirst([small, large]), 0);
  await later.isRight(small);
  assert.deepEqual(requests, ['/small/encoder', '/small/decoder']);
});

test('a download that was cut off goes on the next time, without the pieces that are here', async (t) => {
  const { requests, ends, small, large } = await serve(t, { '/small/encoder': 10 * MB });
  const cache = new FakeCache();
  await assert.rejects(open(cache).files.keepFirst([small, large]), Unreachable);
  assert.ok(!requests.some((path) => path.startsWith('/large')), 'nothing twice as large over such a connection');

  delete ends['/small/encoder'];
  requests.length = 0;
  const next = open(cache);
  assert.equal(await next.files.keepFirst([small, large]), 0);
  assert.deepEqual(requests, [`/small/encoder from ${8 * MB}`]);
  await next.isRight(small);
});

test('if the repository of the small version is gone, the large one is used', async (t) => {
  for (const missing of ['/small/encoder', '/small/decoder']) {
    const { requests, ends, small, large } = await serve(t, { [missing]: 0 });
    const cache = new FakeCache();
    const first = open(cache);
    assert.equal(await first.files.keepFirst([small, large]), 1);
    await first.isRight(large);
    assert.deepEqual(cache.names, ['/large/decoder', '/large/encoder']);

    // Offline, too, and without asking for it again.
    for (const path of Object.keys(FILES)) ends[path] = 1;
    const offline = open(cache);
    assert.equal(await offline.files.keepFirst([small, large]), 1);
    await offline.isRight(large);
    assert.equal(requests.filter((path) => path.startsWith('/large')).length, 2);

    // When it is back, there is no use for the large one any more.
    for (const path of Object.keys(FILES)) delete ends[path];
    assert.equal(await open(cache).files.keepFirst([small, large]), 0);
    assert.deepEqual(cache.names, ['/small/decoder', '/small/encoder']);
  }
});

test('without any version, it says why', async (t) => {
  const { small, large } = await serve(t, { '/small/encoder': 0, '/large/encoder': 0 });
  await assert.rejects(open(new FakeCache()).files.keepFirst([small, large]), /404 .*large\/encoder/);
});

test('what the browser has no space for is downloaded when it is needed', async (t) => {
  const { requests, small, large } = await serve(t);
  const cache = new FakeCache();
  cache.space = 12 * MB;
  const full = open(cache);
  assert.equal(await full.files.keepFirst([small, large]), 0);
  await full.isRight(small);
  assert.ok(requests.includes(`/small/encoder from ${8 * MB}`));

  const without = open();
  assert.equal(await without.files.keepFirst([small, large]), 0);
  await without.isRight(small);
});

test('the memory of each part is given back when the next one is asked for', async (t) => {
  const { small, large } = await serve(t);
  const { files } = open(new FakeCache());
  await files.keepFirst([small, large]);
  const reader = files.open(small[0]!).body!.getReader();
  const { value: first } = await reader.read();
  assert.equal(first!.length, 8 * MB);
  await reader.read();
  assert.equal(first!.length, 0);
});
