// What the server does when Redis is not there. That it works with one was tried by hand, against Valkey.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { redisStore } from '../server/redis-store.ts';
import { Rooms } from '../server/rooms.ts';

/** Rooms can be created and opened soon, and nothing is thrown that would end the process. */
async function goesOnWithout(url: string): Promise<void> {
  const startedAt = performance.now();
  const rooms = new Rooms(await redisStore(url, 200));
  assert.ok(await rooms.create('new', 'languages'));
  assert.equal(await rooms.find('new'), 'languages');
  assert.ok(await rooms.open('some-room', 'languages'));
  await assert.rejects(rooms.find('another'));
  await rooms.copy();
  assert.ok(performance.now() - startedAt < 7000);
}

async function fakeRedis(t: TestContext, serve: (socket: Socket) => void): Promise<string> {
  const server = createServer(serve).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return `redis://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('nobody listens at the address', () => goesOnWithout('redis://127.0.0.1:9'));

test('something listens but never answers', async (t) => goesOnWithout(await fakeRedis(t, () => {})));

test('it answers at first and then hangs', async (t) => {
  let asked = '';
  const url = await fakeRedis(t, (socket) => {
    socket.once('data', () => socket.write('+OK\r\n+OK\r\n')); // to the greeting
    socket.on('data', (data) => (asked += data));
  });
  await goesOnWithout(url);
  assert.match(asked, /GET\r\n\$\d+\r\ntabtitles:1:room:some-room/, 'it really was asked');
});

test('captions expire there soon, and rooms later', async (t) => {
  const commands: string[] = [];
  const url = await fakeRedis(t, (socket) =>
    socket.on('data', (data) => {
      for (const command of String(data).split(/^\*\d+\r\n/m).slice(1)) {
        commands.push(command.split('\r\n').filter((part, i) => i % 2 && part).join(' '));
        socket.write('+OK\r\n');
      }
    }),
  );
  await (await redisStore(url)).save('some-room', { languages: 'languages', terms: 'terms', captions: [] }, 90_000.4);
  assert.ok(commands.includes('SET tabtitles:1:captions:some-room [] PX 90000'), commands.join('\n'));
  assert.ok(commands.includes('SET tabtitles:1:room:some-room languages PX 604800000'));
  assert.ok(commands.includes('SET tabtitles:1:terms:some-room terms PX 604800000'));
});
