// The relay end to end: a real HTTP server and real WebSocket clients on localhost. It cannot read what it passes on, so
// for these tests, base64 without any encryption does. room-client.test.ts has the real thing.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { WebSocket, type WebSocketServer } from 'ws';
import { attachRelay } from '../server/relay.ts';
import { KEEP_CAPTIONS_MS, Rooms, type Connection, type Room, type SavedRoom, type Store } from '../server/rooms.ts';
import { CLOSE, LIMITS, type ClientMessage, type SealedCaption, type ServerMessage } from '../shared/protocol.ts';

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

const PAIR = 'EnglishAndJapanese';
const OTHER = 'GermanAndFrench';

/** A valid room id for each name. */
const idOf = (room: string) => createHash('sha256').update(room).digest('hex').slice(0, 32);
const seal = (text: string) => Buffer.from(text).toString('base64');
const textOf = ({ content }: SealedCaption) => content && Buffer.from(content, 'base64').toString();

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
  client.send({ type: 'join', room: idOf(room), name, token, languages });
  return { client, welcome: await client.next('welcome') };
}

const say = (id: string, text: string, final: boolean) => ({ type: 'caption', id, content: text ? seal(text) : undefined, final }) as const;

test('captions reach everyone in the room, attributed by the server', async () => {
  const ann = await join('room-one', 'Ann');
  const ben = await join('room-one', 'Ben');
  assert.deepEqual((await ann.client.next('people')).people.map((p) => [p.name, p.color]), [['Ann', 0], ['Ben', 1]]);
  ben.client.send({ type: 'mic', mic: 'speaking' });
  assert.deepEqual((await ann.client.next('people')).people.map((p) => p.mic), ['off', 'speaking']);

  // A forged speaker in the message must not matter.
  ann.client.send({ ...say('u1', 'hello there', false), speaker: ben.welcome.you });
  for (const { client } of [ann, ben]) {
    const { caption } = await client.next('caption');
    assert.equal(caption.speaker, ann.welcome.you);
    assert.equal(textOf(caption), 'hello there');
    assert.equal(caption.final, false);
  }
});

test('a finished caption can be replaced, which adds its translation, also for those who join later', async () => {
  const ann = await join('room-two', 'Ann');
  const ben = await join('room-two', 'Ben');
  ann.client.send(say('u1', 'Good morning.', true));
  assert.equal(textOf((await ben.client.next('caption')).caption), 'Good morning.');
  ann.client.send(say('u1', 'Good morning. おはようございます。', true));
  assert.equal(textOf((await ben.client.next('caption')).caption), 'Good morning. おはようございます。');
  const dan = await join('room-two', 'Dan');
  assert.deepEqual(dan.welcome.captions.map(textOf), ['Good morning. おはようございます。']);
});

test('a room keeps the languages that it was created with, whatever the links of the others say', async () => {
  const rooms = new Rooms();
  assert.ok(await rooms.create('new', PAIR));
  assert.ok(await rooms.create('new', OTHER));
  assert.equal((await rooms.open('new', OTHER))!.languages, PAIR);

  // Nobody knows this one any more, so the first link decides.
  const ann = await join('room-gone', 'Ann', undefined, OTHER);
  const ben = await join('room-gone', 'Ben', undefined, PAIR);
  for (const { welcome } of [ann, ben]) assert.equal(welcome.languages, OTHER);
});

test('anyone can change the list of terms, and of two changes made at the same time only the first one counts', async () => {
  const ann = await join('room-terms', 'Ann');
  const ben = await join('room-terms', 'Ben');
  assert.deepEqual([ann.welcome.terms, ann.welcome.edits], [undefined, 0]);
  ann.client.send({ type: 'terms', terms: seal('Kubernetes'), edits: 0 });
  ben.client.send({ type: 'terms', terms: seal('Tabtitles'), edits: 0 });
  const first = await ann.client.next('terms');
  assert.deepEqual(await ben.client.next('terms'), first);
  assert.equal(first.edits, 1);
  // The browser of whoever was too late puts both together.
  ben.client.send({ type: 'terms', terms: seal('both'), edits: 1 });
  for (const { client } of [ann, ben]) assert.deepEqual(await client.next('terms'), { type: 'terms', terms: seal('both'), edits: 2 });
  const { welcome } = await join('room-terms', 'Cat');
  assert.deepEqual([welcome.terms, welcome.edits], [seal('both'), 2]);
});

test('the server knows a room before anyone has joined', async () => {
  const answer = async (question: ClientMessage) => {
    const client = new Client();
    await once(client.socket, 'open');
    client.send(question);
    return (await client.next('room')).found;
  };
  const room = idOf('room-new');
  assert.equal(await answer({ type: 'find', room }), undefined);
  assert.deepEqual(await answer({ type: 'create', room, languages: PAIR }), { languages: PAIR });
  assert.deepEqual(await answer({ type: 'find', room }), { languages: PAIR });
  assert.equal((await join('room-new', 'Ann', undefined, OTHER)).welcome.languages, PAIR);
});

test('rooms do not hear each other', async () => {
  const a = await join('room-aaa', 'A');
  const b = await join('room-bbb', 'B');
  a.client.send(say('u1', 'secret', true));
  await a.client.next('caption');
  b.client.send(say('u1', 'mine', true));
  assert.equal(textOf((await b.client.next('caption')).caption), 'mine');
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
  assert.deepEqual(welcome.captions.map((c) => [textOf(c), c.final]), [['hello world', true], ['still talk', false]]);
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
  assert.deepEqual(welcome.captions.map(textOf), ['hello']);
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
  assert.equal(textOf((await ben.client.next('caption')).caption), 'I was about to say this');
  assert.equal(textOf((await ben.client.next('caption')).caption), 'next');
});

test('joining twice with one token closes the older connection with a code that means "do not retry"', async () => {
  const first = await join('room-twice', 'Ann');
  const closed = first.client.closeCode();
  const second = await join('room-twice', 'Ann', first.welcome.token);
  assert.equal(await closed, CLOSE.REPLACED);
  assert.equal(second.welcome.people.length, 1);
});

test('bad input closes the connection and leaves the server running', async () => {
  const room = idOf('room-odd');
  const bad: (string | object)[] = [
    'not json',
    'null',
    '[]',
    { type: 'join', room: 'x', name: 'A', languages: PAIR },
    { type: 'join', room: '../../etc', name: 'A', languages: PAIR },
    { type: 'find', room: '4829-3710-5620' }, // from a page before the encryption, which must not go on
    { type: 'join', room, name: 'A' },
    { type: 'join', room, languages: PAIR },
    { type: 'join', room, name: 'Not encrypted', languages: PAIR },
    ...['', 'en,ja', ['en', 'ja'], 7, 'x'.repeat(LIMITS.label + 1)].flatMap((languages) => [
      { type: 'join', room, name: 'A', languages },
      { type: 'create', room, languages },
    ]),
    ...['Not encrypted.', '', 7, null, 'x'.repeat(LIMITS.content + 1)].flatMap((content) => [
      { type: 'caption', id: 'u1', content },
      { type: 'terms', terms: content, edits: 0 },
      { type: 'create', room, languages: PAIR, terms: content },
    ]),
    { type: 'terms', terms: seal('Tabtitles') },
    { type: 'terms', terms: seal('Tabtitles'), edits: '0' },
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

test('a full room turns the next person away', async () => {
  for (let i = 0; i < 30; i++) await join('room-full', `P${i}`);
  const late = new Client();
  await once(late.socket, 'open');
  late.send({ type: 'join', room: idOf('room-full'), name: 'Late', languages: PAIR });
  assert.equal(await late.closeCode(), CLOSE.ROOM_FULL);
});

// ---- Rooms, without a network ----

const connection = { send() {}, close() {} };

const openRoom = async (rooms = new Rooms(), id = 'room') => (await rooms.open(id, PAIR))!;

/** What someone who joins now gets to see. */
function history(room: Room): [text: string, final: boolean][] {
  let captions: [string, boolean][] = [];
  const send = (message: ServerMessage) => {
    if (message.type === 'welcome') captions = message.captions.map((c) => [textOf(c)!, c.final]);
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

  const long = 'x'.repeat(6000);
  for (let i = 1; i <= 100; i++) room.caption(ann, say(`b${i}`, long, true));
  assert.equal(history(room).length, 25, '8000 characters each');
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
  assert.equal(await rooms.find('visit-2999'), PAIR);

  // Rooms with people in them do count.
  let opened = 0;
  for (let room; opened < 3000 && (room = await rooms.open(`busy-${opened}`, PAIR)); opened++) room.join(connection, 'A');
  assert.equal(opened, 999);
  assert.equal(await rooms.create('one-more', PAIR), false);
});

test('the captions of an empty room are forgotten after a while, but not the room itself', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rooms = new Rooms();
  const id = 'a-room';
  await rooms.create(id, PAIR);
  /** Somebody looks in and leaves again. Returns the captions that they saw. */
  const visit = async (): Promise<string[]> => {
    let seen: string[] = [];
    const ben: Connection = { send: (m) => void (m.type === 'welcome' && (seen = m.captions.map((c) => textOf(c)!))), close() {} };
    const room = (await rooms.open(id, OTHER))!; // which only counts if it is not known any more
    room.leave(room.join(ben, 'Ben')!, ben, true);
    return seen;
  };
  const room = await openRoom(rooms, id);
  const ann = room.join(connection, 'Ann')!;
  room.caption(ann, say('u1', 'secret', true));
  t.mock.timers.tick(KEEP_CAPTIONS_MS * 3);
  assert.deepEqual(await visit(), ['secret'], 'not while somebody is there');
  room.leave(ann, connection, true);
  t.mock.timers.tick(KEEP_CAPTIONS_MS - 1);
  assert.deepEqual(await visit(), ['secret'], 'which starts the time again');
  t.mock.timers.tick(KEEP_CAPTIONS_MS);
  assert.deepEqual(await visit(), []);
  assert.deepEqual(await rooms.find(id), PAIR);
});

/** A store that can be told not to answer. */
function fakeStore() {
  const saved = new Map<string, SavedRoom>();
  const state = { saved, answers: true };
  const store: Store = {
    load: async (id) => (state.answers ? structuredClone(saved.get(id)) : Promise.reject(new Error('no answer'))),
    save: async (id, room) => void (state.answers ? saved.set(id, structuredClone(room)) : assert.fail('no answer')),
  };
  return { ...state, store, silence: (on: boolean) => (state.answers = !on) };
}

test('with a store, rooms go on after a restart of the server', async () => {
  const { store } = fakeStore();
  const before = new Rooms(store);
  const id = 'a-room';
  await before.create(id, PAIR, 'Tabtitles');
  const room = await openRoom(before, id);
  room.join(connection, 'Ann');
  room.setTerms({ terms: 'TabtitlesAndKubernetes', edits: 0 });
  const ben = room.join(connection, 'Ben')!;
  room.caption(ben, say('u1', 'Good morning.', true));
  room.caption(ben, say('u1', 'Good morning. おはようございます。', true));
  room.caption(ben, say('u2', 'I was about', false));
  await before.copy();

  const after = new Rooms(store);
  assert.deepEqual(await after.find(id), PAIR);
  assert.equal(await after.find('another'), undefined);
  const [one, two] = await Promise.all([after.open(id, OTHER), openRoom(after, id)]); // at the same moment
  assert.equal(one, two);
  assert.deepEqual(one!.languages, PAIR);
  const back = one!.join(connection, 'Ben', ben.token)!;
  assert.equal(back.color, 1, 'the same as in his earlier captions, although Ann is not back yet');
  assert.deepEqual(one!.saved.captions.map(textOf), ['Good morning. おはようございます。']);
  assert.equal(one!.saved.terms, 'TabtitlesAndKubernetes');
});

test('a store that does not answer is not mistaken for one without the room, and gets its history back', async () => {
  const { saved, store, silence } = fakeStore();
  const before = new Rooms(store);
  const id = 'a-room';
  await before.create(id, PAIR, 'Tabtitles');
  const ann = (await openRoom(before, id)).join(connection, 'Ann')!;
  (await openRoom(before, id)).caption(ann, say('u1', 'before the restart', true));
  await before.copy();

  silence(true);
  const after = new Rooms(store);
  await assert.rejects(after.find(id));
  const room = await openRoom(after, id); // the captions go on
  room.caption(room.join(connection, 'Ann', ann.token)!, say('v1', 'after it', true));
  await after.copy();
  assert.equal(saved.get(id)!.captions.length, 1);
  silence(false);
  await after.copy();
  assert.deepEqual(saved.get(id)!.captions.map(textOf), ['before the restart', 'after it']);
  assert.deepEqual(room.saved.captions.map(textOf), ['before the restart', 'after it']);
  assert.equal(room.saved.terms, 'Tabtitles');
});

test('nobody can fill the store with rooms, nor create too many', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const rooms = new Rooms();
  let i = 0;
  const count = async (open: () => Promise<unknown>) => {
    let opened = 0;
    while (opened < 1000 && (await open())) opened++;
    return opened;
  };
  assert.equal(await count(() => rooms.create(`new-${i++}`, PAIR)), 60);
  now += 6500;
  assert.equal(await count(() => rooms.create(`new-${i++}`, PAIR)), 1, 'ten a minute');

  // Codes that somebody made up. With a store, the server can tell.
  const withStore = new Rooms(fakeStore().store);
  await withStore.create('real', PAIR);
  assert.equal(await count(() => withStore.open(`made-up-${i++}`, PAIR)), 59);
  assert.ok(await withStore.open('real', PAIR));
});

test('a store that was restarted gets all rooms again, also those that nobody uses', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { saved, store } = fakeStore();
  const rooms = new Rooms(store);
  const id = 'a-room';
  await rooms.create(id, PAIR);
  await rooms.copy();
  saved.clear();
  t.mock.timers.tick(3 * 60_000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(saved.get(id)?.languages, PAIR);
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

  const impatient = await say({ type: 'join', room: idOf('slow-room'), name: 'Ben', languages: PAIR });
  impatient.close(1000);
  await once(impatient, 'close');
  while (sockets.clients.size) await new Promise((resolve) => setTimeout(resolve, 5));
  waiting.at(-1)!.answer();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual((await openRoom(rooms, idOf('slow-room'))).people(), []);

  t.mock.method(console, 'error', () => {});
  const curious = await say({ type: 'find', room: idOf('some-room') });
  waiting.at(-1)!.fail();
  assert.equal((await once(curious, 'close'))[0], 1011);
  const next = await say({ type: 'join', room: idOf('other-room'), name: 'Cat', languages: PAIR });
  waiting.at(-1)!.answer();
  assert.equal(JSON.parse(String((await once(next, 'message'))[0])).type, 'welcome');
  next.close();
});
