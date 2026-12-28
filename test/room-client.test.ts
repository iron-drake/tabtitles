// The browser's side of the connection, against the real relay. Node lacks only a few of the
// browser features it uses.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { WebSocketServer } from 'ws';
import { attachRelay } from '../server/relay.ts';
import type { Caption } from '../shared/protocol.ts';
import { RoomClient, ask } from '../src/room-client.ts';

let server: Server;
let relay: WebSocketServer;

before(async () => {
  server = createServer();
  relay = attachRelay(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stored = new Map<string, string>();
  const browser = {
    location: { protocol: 'http:', host: `127.0.0.1:${(server.address() as AddressInfo).port}` },
    sessionStorage: { getItem: (key: string) => stored.get(key), setItem: (key: string, value: string) => stored.set(key, value) },
    addEventListener() {},
    removeEventListener() {},
  };
  for (const [name, value] of Object.entries(browser)) Object.defineProperty(globalThis, name, { value });
});
after(() => {
  for (const socket of relay.clients) socket.terminate();
  server.close();
});

class Speaker {
  received: Caption[] = [];
  #welcomed = Promise.withResolvers<void>();
  client: RoomClient;

  constructor(room: string) {
    this.client = new RoomClient(room, 'Ann', ['en', 'ja'], {
      welcome: () => this.#welcomed.resolve(),
      people() {},
      caption: (caption) => this.received.push(caption),
      offline: () => (this.#welcomed = Promise.withResolvers()),
    });
  }
  online(): Promise<void> {
    return this.#welcomed.promise;
  }
  say(id: string, text: string, translation?: string): void {
    this.client.caption({ id, text, final: true, lang: 'en', translation });
  }
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 20));
}

const dropConnections = () => relay.clients.forEach((socket) => socket.terminate());

test('everything said during a long outage arrives once, in order', { timeout: 20_000 }, async () => {
  const ann = new Speaker('room-outage');
  await ann.online();
  dropConnections();
  // More than the relay accepts in one go, so it closes the connection a few times on the way.
  const said = Array.from({ length: 300 }, (_, i) => `sentence ${i}`);
  said.forEach((text, i) => ann.say(`u${i}`, text));
  await until(() => ann.received.length >= said.length);
  assert.deepEqual(ann.received.map((c) => c.text), said);
  ann.client.leave();
});

test('a caption is not sent again after it arrived, even if the relay had to shorten it', { timeout: 20_000 }, async () => {
  const ann = new Speaker('room-again');
  await ann.online();
  ann.say('u1', 'word '.repeat(3000));
  ann.say('u2', ' two\n lines ');
  await until(() => ann.received.length === 2);
  assert.equal(ann.received[1]?.text, 'two lines');

  dropConnections();
  await until(() => relay.clients.size === 0);
  await until(() => relay.clients.size === 1);
  await ann.online();
  ann.say('u3', 'three');
  await until(() => ann.received.some((c) => c.id === 'u3'));
  assert.deepEqual(ann.received.map((c) => c.id), ['u1', 'u2', 'u3']);
  ann.client.leave();
});

test('a translation that was made during an outage still arrives', { timeout: 20_000 }, async () => {
  const ann = new Speaker('room-translated');
  await ann.online();
  ann.say('u1', 'Good morning.');
  await until(() => ann.received.length === 1);
  dropConnections();
  await until(() => relay.clients.size === 0);
  ann.say('u1', 'Good morning.', 'おはようございます。');
  await until(() => ann.received.length === 2);
  assert.equal(ann.received[1]!.translation, 'おはようございます。');
  ann.client.leave();
});

test('what is said while joining again comes after what was said during the outage', { timeout: 20_000 }, async () => {
  const ann = new Speaker('room-order');
  await ann.online();
  dropConnections();
  await until(() => relay.clients.size === 0);
  ann.say('u1', 'during the outage');
  const { send } = WebSocket.prototype;
  WebSocket.prototype.send = function (data) {
    send.call(this, data); // the request to join
    WebSocket.prototype.send = send;
    ann.say('u2', 'before the answer');
  };
  await until(() => ann.received.length === 2);
  assert.deepEqual(ann.received.map((c) => c.id), ['u1', 'u2']);
  ann.client.leave();
});

test('the page can create a room and ask about one, and learns why if it cannot', async () => {
  const { code, languages } = (await ask({ type: 'create', languages: ['en', 'ja'] }))!;
  assert.deepEqual(languages, ['en', 'ja']);
  assert.deepEqual(await ask({ type: 'find', room: code }), { code, languages });
  assert.equal(await ask({ type: 'find', room: '0000-0000-0000' }), undefined);
  await assert.rejects(ask({ type: 'nonsense' } as never), /Try reloading/);
});
