// The relay end to end: a real HTTP server and real WebSocket clients on localhost.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { WebSocket, type WebSocketServer } from 'ws';
import { attachRelay } from '../server/relay.ts';
import { KEEP_CAPTIONS_MS, Rooms, type Connection, type Room, type SavedRoom, type Store } from '../server/rooms.ts';
import type { Pair } from '../shared/languages.ts';
import { CLOSE, type ClientMessage, type ServerMessage } from '../shared/protocol.ts';

let server: Server;
let relay: WebSocketServer;
let url: string;

before(async () => {
  server = createServer();
  relay = attachRelay(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
});
after(() => {
  for (const socket of relay.clients) socket.terminate();
  server.close();
});

const PAIR: Pair = ['en', 'ja'];

type Of<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

class Client {
  socket = new WebSocket(url);
  #inbox: ServerMessage[] = [];
  #wake = () => {};

  constructor() {
    this.socket.on('message', (data) => {
      this.#inbox.push(JSON.parse(data.toString()));
      this.#wake();
    });
  }
  /** Resolves with the next message of this type, skipping any others before it. */
  async next<T extends ServerMessage['type']>(type: T): Promise<Of<T>> {
    for (;;) {
      const message = this.#inbox.shift();
      if (message?.type === type) return message as Of<T>;
      if (!message) await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
  send(message: ClientMessage | object | string): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }
  async closeCode(): Promise<number> {
    const [code] = await once(this.socket, 'close');
    return code as number;
  }
}

async function join(
  room: string,
  name: string,
  token?: string,
  languages = PAIR,
): Promise<{ client: Client; welcome: Of<'welcome'> }> {
  const client = new Client();
  await once(client.socket, 'open');
  client.send({ type: 'join', room, name, token, languages });
  return { client, welcome: await client.next('welcome') };
}

const say = (id: string, text: string, final: boolean) => ({ type: 'caption', id, text, final, lang: 'en' }) as const;

test('captions reach everyone in the room, attributed by the server', async () => {
  const ann = await join('room-one', 'Ann');
  const ben = await join('room-one', 'Ben');
  assert.deepEqual((await ann.client.next('people')).people.map((p) => [p.name, p.color]), [['Ann', 0], ['Ben', 1]]);
  ben.client.send({ type: 'mic', mic: 'speaking' });
  assert.deepEqual((await ann.client.next('people')).people.map((p) => p.mic), ['off', 'speaking']);

  // A forged speaker or name in the message must not matter.
  ann.client.send({ ...say('u1', 'hello there', false), speaker: ben.welcome.you, name: 'Ben' });
  for (const { client } of [ann, ben]) {
    const { caption } = await client.next('caption');
    assert.equal(caption.speaker, ann.welcome.you);
    assert.equal(caption.name, 'Ann');
    assert.equal(caption.text, 'hello there');
    assert.equal(caption.final, false);
  }
});

test('translations follow their captions, also for those who join later', async () => {
  const ann = await join('room-two', 'Ann');
  const ben = await join('room-two', 'Ben');
  ann.client.send(say('u1', 'Good morning.', true));
  assert.equal((await ben.client.next('caption')).caption.translation, undefined);
  ann.client.send({ ...say('u1', 'Good morning.', true), translation: ' おはよう\nございます。 ' });
  assert.equal((await ben.client.next('caption')).caption.translation, 'おはよう ございます。');
  const dan = await join('room-two', 'Dan');
  assert.deepEqual(dan.welcome.captions.map((c) => [c.text, c.translation]), [['Good morning.', 'おはよう ございます。']]);
});

test('a room keeps the languages that it was created with, whatever the links of the others say', async () => {
  const rooms = new Rooms();
  const code = (await rooms.create(['en', 'ja']))!;
  assert.deepEqual((await rooms.open(code, ['de', 'fr']))!.languages, ['en', 'ja']);

  // Nobody knows this one any more, so the first link decides.
  const ann = await join('room-gone', 'Ann', undefined, ['ja', 'ko']);
  const ben = await join('room-gone', 'Ben', undefined, ['en', 'ja']);
  for (const { welcome } of [ann, ben]) assert.deepEqual(welcome.languages, ['ja', 'ko']);
});

test('the server hands out codes that people can say and type, and knows them before anyone has joined', async () => {
  const answer = async (question: ClientMessage) => {
    const client = new Client();
    await once(client.socket, 'open');
    client.send(question);
    return (await client.next('room')).found;
  };
  const { code, languages } = (await answer({ type: 'create', languages: PAIR }))!;
  assert.match(code, /^\d{4}-\d{4}-\d{4}$/);
  assert.deepEqual(languages, PAIR);
  assert.deepEqual(await answer({ type: 'find', room: code }), { code, languages });
  assert.equal(await answer({ type: 'find', room: '0000-0000-000x' }), undefined);
  assert.deepEqual((await join(code, 'Ann', undefined, ['de', 'fr'])).welcome.languages, PAIR);
  assert.notEqual((await answer({ type: 'create', languages: PAIR }))!.code, code);
});

test('rooms do not hear each other', async () => {
  const a = await join('room-aaa', 'A');
  const b = await join('room-bbb', 'B');
  a.client.send(say('u1', 'secret', true));
  await a.client.next('caption');
  b.client.send(say('u1', 'mine', true));
  assert.equal((await b.client.next('caption')).caption.text, 'mine');
});

test('late joiners get earlier captions, with interim text replaced and empty finals removed', async () => {
  const ann = await join('room-late', 'Ann');
  ann.client.send(say('u1', 'hel', false));
  ann.client.send(say('u1', 'hello world', true));
  ann.client.send(say('u2', 'cough', false));
  ann.client.send(say('u2', '', true));
  ann.client.send(say('u3', 'still talk', false));
  for (let i = 0; i < 5; i++) await ann.client.next('caption');
  const { welcome } = await join('room-late', 'Ben');
  assert.deepEqual(welcome.captions.map((c) => [c.text, c.final]), [['hello world', true], ['still talk', false]]);
});

test('a dropped connection resumes the same identity without looking like a second person', async () => {
  const ann = await join('room-drop', 'Ann');
  const ben = await join('room-drop', 'Ben');
  ann.client.socket.terminate();
  await once(ann.client.socket, 'close');
  const back = await join('room-drop', 'Ann', ann.welcome.token);
  assert.deepEqual((await ben.client.next('people')).people.map((p) => p.name), ['Ann', 'Ben'], 'Ben never saw Ann leave');
  assert.equal(back.welcome.you, ann.welcome.you);
  assert.deepEqual(back.welcome.people.map((p) => p.name), ['Ann', 'Ben']);

  // It repeats every final it is unsure about. That must not show up twice.
  back.client.send(say('u1', 'hello', true));
  back.client.send(say('u1', 'hello', true));
  await back.client.next('caption');
  await back.client.next('caption');
  const { welcome } = await join('room-drop', 'Cat');
  assert.deepEqual(welcome.captions.map((c) => c.text), ['hello']);
});

test('leaving on purpose removes the person at once and settles their unfinished caption', async () => {
  const ann = await join('room-leave', 'Ann');
  const ben = await join('room-leave', 'Ben');
  ann.client.send(say('u1', 'I was about to', false));
  assert.equal((await ben.client.next('caption')).caption.final, false);
  const leftAt = Date.now();
  ann.client.socket.close(1000);
  assert.equal((await ben.client.next('caption')).caption.final, true);
  assert.ok(Date.now() - leftAt < 2000, 'without the wait for someone who may come back');
  assert.deepEqual((await ben.client.next('people')).people.map((p) => p.name), ['Ben']);

  // If they were only offline for a while, the whole sentence still arrives in the end.
  const back = await join('room-leave', 'Ann', ann.welcome.token);
  back.client.send(say('u1', 'I was about to say this', true));
  back.client.send(say('u1', 'late interim', false));
  back.client.send(say('u2', 'next', true));
  assert.equal((await ben.client.next('caption')).caption.text, 'I was about to say this');
  assert.equal((await ben.client.next('caption')).caption.text, 'next');
});

test('joining twice with one token closes the older connection with a code that means "do not retry"', async () => {
  const first = await join('room-twice', 'Ann');
  const closed = first.client.closeCode();
  const second = await join('room-twice', 'Ann', first.welcome.token);
  assert.equal(await closed, CLOSE.REPLACED);
  assert.equal(second.welcome.people.length, 1);
});

test('bad input closes the connection and leaves the server running', async () => {
  const bad: (string | object)[] = [
    'not json',
    'null',
    '[]',
    { type: 'join', room: 'x', name: 'A', languages: PAIR },
    { type: 'join', room: '../../etc', name: 'A', languages: PAIR },
    { type: 'join', room: 'room-odd', name: 'A' },
    ...[[], ['en'], ['en', 'en'], ['en', 'ja', 'de'], ['en', 'xx'], 'en,ja', 7].flatMap((languages) => [
      { type: 'join', room: 'room-odd', name: 'A', languages },
      { type: 'create', languages },
    ]),
    { type: 'nonsense' },
  ];
  for (const message of bad) {
    const client = new Client();
    await once(client.socket, 'open');
    client.send(message);
    assert.equal(await client.closeCode(), CLOSE.BAD_MESSAGE, JSON.stringify(message));
  }
  const huge = new Client();
  await once(huge.socket, 'open');
  huge.send('x'.repeat(20_000));
  assert.equal(await huge.closeCode(), 1009);

  const flood = await join('room-flood', 'F');
  const closed = flood.client.closeCode();
  for (let i = 0; i < 200; i++) flood.client.send(say(`u${i}`, 'spam', true));
  assert.equal(await closed, CLOSE.TOO_FAST);
  await join('room-still-up', 'OK');
});

test('names and text are cleaned and shortened', async () => {
  const { client, welcome } = await join('room-clean', '  A\n\u0000B\t ');
  assert.equal(welcome.people[0]?.name, 'A B');
  client.send(say('u1', '😀'.repeat(1500), true));
  const { caption } = await client.next('caption');
  assert.equal([...caption.text].length, 1000);
  assert.ok(caption.text.isWellFormed());
});

test('a full room turns the next person away', async () => {
  for (let i = 0; i < 30; i++) await join('room-full', `P${i}`);
  const late = new Client();
  await once(late.socket, 'open');
  late.send({ type: 'join', room: 'room-full', name: 'Late', languages: PAIR });
  assert.equal(await late.closeCode(), CLOSE.ROOM_FULL);
});

// ---- Rooms, without a network ----

const connection = { send() {}, close() {} };

const openRoom = async (rooms = new Rooms(), code = 'room') => (await rooms.open(code, PAIR))!;

/** What someone who joins now gets to see. */
function history(room: Room): [text: string, final: boolean][] {
  let captions: [string, boolean][] = [];
  const send = (message: ServerMessage) => {
    if (message.type === 'welcome') captions = message.captions.map((c) => [c.text, c.final]);
  };
  room.join({ ...connection, send }, 'Late');
  return captions;
}

test('a restarted server recognises people by their token', async () => {
  const before = (await openRoom()).join(connection, 'Ann')!;
  const after = (await openRoom()).join(connection, 'Ann', before.token)!;
  assert.equal(after.id, before.id);
  assert.notEqual((await openRoom()).join(connection, 'Ann')!.id, before.id);
});

test('no two people have the same colour, even if someone returns after theirs was given away', async () => {
  const room = await openRoom();
  const ann = room.join(connection, 'Ann')!;
  room.join(connection, 'Ben');
  room.leave(ann, connection, true);
  room.join(connection, 'Cat');
  room.join(connection, 'Ann', ann.token);
  assert.deepEqual(room.people().map((p) => [p.name, p.color]), [['Ben', 1], ['Cat', 0], ['Ann', 2]]);
});

test('a sentence cut off by a reload is settled by the next one', async () => {
  const room = await openRoom();
  const ann = room.join(connection, 'Ann')!;
  room.caption(ann, say('u1', 'I was about to', false));
  room.caption(ann, say('v1', 'Hello again', false));
  assert.deepEqual(history(room), [['I was about to', true], ['Hello again', false]]);
});

test('a room keeps its last captions, but not a flood of long ones', async () => {
  const room = await openRoom();
  const ann = room.join(connection, 'Ann')!;
  for (let i = 1; i <= 250; i++) room.caption(ann, say(`a${i}`, `sentence ${i}`, true));
  assert.equal(history(room).length, 200);
  assert.deepEqual(history(room)[0], ['sentence 51', true]);

  const long = '😀'.repeat(1000);
  for (let i = 1; i <= 100; i++) room.caption(ann, { ...say(`b${i}`, long, true), translation: long });
  assert.equal(history(room).length, 25, '4000 characters each');
  room.caption(ann, say('c', 'And this', false));
  assert.deepEqual(history(room).at(-1), ['And this', false]);
});

test('abandoned rooms never keep a new one from opening', async () => {
  const rooms = new Rooms();
  const busy = await openRoom(rooms, 'busy');
  busy.caption(busy.join(connection, 'A')!, say('u1', 'still here', true));
  for (let i = 0; i < 3000; i++) {
    const room = await rooms.open(`visit-${i}`, PAIR);
    assert.ok(room, `room ${i}`);
    room.leave(room.join(connection, 'A')!, connection, true);
  }
  assert.deepEqual(history(busy), [['still here', true]]);
  assert.equal(await rooms.find('visit-0'), undefined, 'forgotten, because so many came later');
  assert.deepEqual(await rooms.find('visit-2999'), PAIR);

  // Rooms with people in them do count.
  let opened = 0;
  for (let room; opened < 3000 && (room = await rooms.open(`busy-${opened}`, PAIR)); opened++) room.join(connection, 'A');
  assert.equal(opened, 999);
  assert.equal(await rooms.create(PAIR), null);
});

test('the captions of an empty room are forgotten after a while, but not the room itself', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rooms = new Rooms();
  const code = (await rooms.create(PAIR))!;
  /** Somebody looks in and leaves again. Returns the captions that they saw. */
  const visit = async (): Promise<string[]> => {
    let seen: string[] = [];
    const ben: Connection = { send: (m) => void (m.type === 'welcome' && (seen = m.captions.map((c) => c.text))), close() {} };
    const room = (await rooms.open(code, ['de', 'fr']))!; // which only counts if it is not known any more
    room.leave(room.join(ben, 'Ben')!, ben, true);
    return seen;
  };
  const room = await openRoom(rooms, code);
  const ann = room.join(connection, 'Ann')!;
  room.caption(ann, say('u1', 'secret', true));
  t.mock.timers.tick(KEEP_CAPTIONS_MS * 3);
  assert.deepEqual(await visit(), ['secret'], 'not while somebody is there');
  room.leave(ann, connection, true);
  t.mock.timers.tick(KEEP_CAPTIONS_MS - 1);
  assert.deepEqual(await visit(), ['secret'], 'which starts the time again');
  t.mock.timers.tick(KEEP_CAPTIONS_MS);
  assert.deepEqual(await visit(), []);
  assert.deepEqual(await rooms.find(code), PAIR);
});

/** A store that can be told not to answer. */
function fakeStore() {
  const saved = new Map<string, SavedRoom>();
  const state = { saved, answers: true };
  const store: Store = {
    load: async (code) => (state.answers ? structuredClone(saved.get(code)) : Promise.reject(new Error('no answer'))),
    save: async (code, room) => void (state.answers ? saved.set(code, structuredClone(room)) : assert.fail('no answer')),
  };
  return { ...state, store, silence: (on: boolean) => (state.answers = !on) };
}

test('with a store, rooms go on after a restart of the server', async () => {
  const { store } = fakeStore();
  const before = new Rooms(store);
  const code = (await before.create(PAIR))!;
  const room = await openRoom(before, code);
  room.join(connection, 'Ann');
  const ben = room.join(connection, 'Ben')!;
  room.caption(ben, say('u1', 'Good morning.', true));
  room.caption(ben, { ...say('u1', 'Good morning.', true), translation: 'おはようございます。' });
  room.caption(ben, say('u2', 'I was about', false));
  await before.copy();

  const after = new Rooms(store);
  assert.deepEqual(await after.find(code), PAIR);
  assert.equal(await after.find('0000-0000-0000'), undefined);
  const [one, two] = await Promise.all([after.open(code, ['de', 'fr']), openRoom(after, code)]); // at the same moment
  assert.equal(one, two);
  assert.deepEqual(one!.languages, PAIR);
  const back = one!.join(connection, 'Ben', ben.token)!;
  assert.equal(back.color, 1, 'the same as in his earlier captions, although Ann is not back yet');
  assert.deepEqual(one!.finished.map((c) => [c.text, c.translation]), [['Good morning.', 'おはようございます。']]);
});

test('a store that does not answer is not mistaken for one without the room, and gets its history back', async () => {
  const { saved, store, silence } = fakeStore();
  const before = new Rooms(store);
  const code = (await before.create(PAIR))!;
  const ann = (await openRoom(before, code)).join(connection, 'Ann')!;
  (await openRoom(before, code)).caption(ann, say('u1', 'before the restart', true));
  await before.copy();

  silence(true);
  const after = new Rooms(store);
  await assert.rejects(after.find(code));
  const room = await openRoom(after, code); // the captions go on
  room.caption(room.join(connection, 'Ann', ann.token)!, say('v1', 'after it', true));
  await after.copy();
  assert.equal(saved.get(code)!.captions.length, 1);
  silence(false);
  await after.copy();
  assert.deepEqual(saved.get(code)!.captions.map((c) => c.text), ['before the restart', 'after it']);
  assert.deepEqual(room.finished.map((c) => c.text), ['before the restart', 'after it']);
});

test('nobody can fill the store with rooms, nor create too many', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const rooms = new Rooms();
  const count = async (open: () => Promise<unknown>) => {
    let opened = 0;
    while (opened < 1000 && (await open())) opened++;
    return opened;
  };
  assert.equal(await count(() => rooms.create(PAIR)), 60);
  now += 6500;
  assert.equal(await count(() => rooms.create(PAIR)), 1, 'ten a minute');

  // Codes that somebody made up. With a store, the server can tell.
  const withStore = new Rooms(fakeStore().store);
  const real = (await withStore.create(PAIR))!;
  let i = 0;
  assert.equal(await count(() => withStore.open(`made-up-${i++}`, PAIR)), 59);
  assert.ok(await withStore.open(real, PAIR));
});

test('a store that was restarted gets all rooms again, also those that nobody uses', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { saved, store } = fakeStore();
  const rooms = new Rooms(store);
  const code = (await rooms.create(PAIR))!;
  await rooms.copy();
  saved.clear();
  t.mock.timers.tick(3 * 60_000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(saved.get(code)?.languages, PAIR);
});

test('a slow or broken store does not leave anybody behind in a room, nor take the server with it', async (t) => {
  const waiting: { answer: () => void; fail: () => void }[] = [];
  const load = () => new Promise<undefined>((resolve, reject) => waiting.push({ answer: () => resolve(undefined), fail: () => reject(new Error('gone')) }));
  const rooms = new Rooms({ load, save: async () => {} });
  const slow = createServer();
  const sockets = attachRelay(slow, rooms);
  slow.listen(0, '127.0.0.1');
  await once(slow, 'listening');
  t.after(() => slow.close());
  const say = async (question: object) => {
    const socket = new WebSocket(`ws://127.0.0.1:${(slow.address() as AddressInfo).port}/ws`);
    await once(socket, 'open');
    const before = waiting.length;
    socket.send(JSON.stringify(question));
    while (waiting.length === before) await new Promise((resolve) => setTimeout(resolve, 5));
    return socket;
  };

  const impatient = await say({ type: 'join', room: 'slow-room', name: 'Ben', languages: PAIR });
  impatient.close(1000);
  await once(impatient, 'close');
  while (sockets.clients.size) await new Promise((resolve) => setTimeout(resolve, 5));
  waiting.at(-1)!.answer();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual((await openRoom(rooms, 'slow-room')).people(), []);

  t.mock.method(console, 'error', () => {});
  const curious = await say({ type: 'find', room: 'some-room' });
  waiting.at(-1)!.fail();
  assert.equal((await once(curious, 'close'))[0], 1011);
  const next = await say({ type: 'join', room: 'other-room', name: 'Cat', languages: PAIR });
  waiting.at(-1)!.answer();
  assert.equal(JSON.parse(String((await once(next, 'message'))[0])).type, 'welcome');
  next.close();
});
