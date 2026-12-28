import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { staticFiles } from '../server/static-files.ts';

let root: string;
let server: Server;

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'tabtitles-'));
  mkdirSync(join(root, 'site/assets'), { recursive: true });
  writeFileSync(join(root, 'secret.txt'), 'secret');
  writeFileSync(join(root, 'site/index.html'), '<h1>hello</h1>');
  writeFileSync(join(root, 'site/assets/app-1a2b.js'), 'plain');
  writeFileSync(join(root, 'site/assets/app-1a2b.js.br'), 'compressed');
  writeFileSync(join(root, 'site/assets/gone.wasm'), 'x');
  server = createServer(staticFiles(join(root, 'site')));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
after(() => {
  server.close();
  rmSync(root, { recursive: true });
});

/** Not fetch(), which would tidy up the paths and headers under test. */
async function get(path: string, headers = {}, method = 'GET'): Promise<{ response: IncomingMessage; body: string }> {
  const { port } = server.address() as AddressInfo;
  const sent = request({ host: '127.0.0.1', port, path, method, headers, agent: false }).end();
  const [response] = (await once(sent, 'response')) as [IncomingMessage];
  let body = '';
  for await (const chunk of response) body += chunk;
  return { response, body };
}

test('serves the page and its assets, compressed for browsers that can read it', async () => {
  const page = await get('/?utm=1');
  assert.equal(page.body, '<h1>hello</h1>');
  assert.equal(page.response.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.response.headers['cache-control'], 'no-cache');

  const plain = await get('/assets/app-1a2b.js');
  assert.equal(plain.body, 'plain');
  assert.equal(plain.response.headers['content-encoding'], undefined);
  assert.match(plain.response.headers['cache-control']!, /immutable/);

  const compressed = await get('/assets/app-1a2b.js', { 'accept-encoding': 'gzip, br' });
  assert.equal(compressed.body, 'compressed');
  assert.equal(compressed.response.headers['content-encoding'], 'br');
  assert.equal(compressed.response.headers['content-type'], 'text/javascript');

  const head = await get('/', {}, 'HEAD');
  assert.equal(head.response.headers['content-length'], '14');
  assert.equal(head.body, '');
});

test('serves nothing else', async () => {
  for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/assets', '/assets/', '//index.html', '/nope']) {
    assert.equal((await get(path)).response.statusCode, 404, path);
  }
  assert.equal((await get('/', {}, 'POST')).response.statusCode, 404);
});

test('odd requests and vanished files do not take the server down', async () => {
  for (const range of ['bytes=100-50', 'bytes=0-99999999999999999999', 'nonsense']) {
    assert.equal((await get('/', { range })).body, '<h1>hello</h1>', range);
  }
  rmSync(join(root, 'site/assets/gone.wasm')); // as when the site is rebuilt under a running server
  await assert.rejects(get('/assets/gone.wasm'));
  assert.equal((await get('/')).response.statusCode, 200);
});
