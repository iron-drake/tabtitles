// The browser's side of the connection, against the real relay. Node lacks only a few of the
// browser features it uses.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import { attachRelay } from '../server/relay.ts';
import { Rooms } from '../server/rooms.ts';
import { LIMITS, PURPOSE, nameOfSound, type Caption, type Person } from '../shared/protocol.ts';
import { RoomClient, createRoom, findRoom, type RoomEvents } from '../src/room-client.ts';
import { newCode, problemWith, roomKeys, tidyCode } from '../src/room-keys.ts';

let server: Server;
let relay: WebSocketServer;
const rooms = new Rooms();
/** Everything that went through the server, in both directions. */
let traffic = '';

before(async () => {
  server = createServer();
  relay = attachRelay(server, rooms);
  relay.on('connection', (socket) => {
    socket.on('message', (data) => (traffic += data));
    const { send } = socket;
    socket.send = (data: string) => {
      traffic += data;
      send.call(socket, data, {});
    };
  });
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
  /** Those that were there before. */
  earlier: Caption[] = [];
  people: Person[] = [];
  terms: string[] = [];
  #welcomed = Promise.withResolvers<void>();
  client: RoomClient;

  you = '';

  constructor(room: string, name = 'Ann', role?: string) {
    const events: RoomEvents = {
      welcome: ({ you, people, captions }) => {
        this.you = you;
        this.people = people;
        this.earlier = captions;
        this.#welcomed.resolve();
      },
      people: (people) => (this.people = people),
      caption: (caption) => this.received.push(caption),
      terms: (terms) => (this.terms = terms),
      offline: () => (this.#welcomed = Promise.withResolvers()),
    };
    this.client = new RoomClient(room, name, ['en', 'ja'], events, role);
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
  const ann = new Speaker(newCode());
  await ann.online();
  dropConnections();
  // More than the relay accepts in one go, so it closes the connection a few times on the way.
  const said = Array.from({ length: 300 }, (_, i) => `sentence ${i}`);
  said.forEach((text, i) => ann.say(`u${i}`, text));
  await until(() => ann.received.length >= said.length);
  assert.deepEqual(ann.received.map((c) => c.text), said);
  ann.client.leave();
});

test('a caption is not sent again after it arrived, even if it had to be shortened', { timeout: 20_000 }, async () => {
  const ann = new Speaker(newCode());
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
  const ann = new Speaker(newCode());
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

const texts = (captions: Caption[]) => captions.map(({ id, text }) => `${id}: ${text}`);

test('a caption that its speaker has corrected or deleted does not come back', { timeout: 20_000 }, async () => {
  const code = newCode();
  const [ann, ben] = [new Speaker(code), new Speaker(code, 'Ben')];
  await Promise.all([ann.online(), ben.online()]);
  ann.say('u1', 'Thanks, Kristen.');
  ann.say('u1', 'Thanks, Kirsten.'); // before the server has answered
  ann.say('u2', 'Yeah.');
  ann.say('u2', '');
  await until(() => ben.received.length === 4 && ann.received.length >= 2);
  assert.deepEqual(texts(ben.received), ['u1: Thanks, Kristen.', 'u1: Thanks, Kirsten.', 'u2: Yeah.', 'u2: ']);
  assert.deepEqual(texts(ann.received), ['u1: Thanks, Kirsten.', 'u2: ']);
  for (const { client } of [ann, ben]) client.leave();
});

test('others at the same microphone have a number', { timeout: 20_000 }, async () => {
  const code = newCode();
  const [ann, ben] = [new Speaker(code), new Speaker(code, 'Ben')];
  await Promise.all([ann.online(), ben.online()]);
  const say = (voice: unknown) => ann.client.caption({ id: 'u1', text: 'Hello.', final: true, lang: 'en', voice: voice as number });
  for (const voice of [undefined, 1, 2, 0, -1, 'somebody', 1e9]) say(voice);
  await until(() => ben.received.length === 7);
  assert.deepEqual(ben.received.slice(0, 4).map(({ name, voice }) => [name, voice]), [['Ann', undefined], ['Ann 2', 1], ['Ann 3', 2], ['Ann', undefined]]);
  assert.ok(ben.received.slice(4).every(({ voice }) => voice === undefined), 'whatever the browser of somebody else sends');
  for (const { client } of [ann, ben]) client.leave();
});

test('a caption can be corrected during an outage', { timeout: 20_000 }, async () => {
  const code = newCode();
  const ann = new Speaker(code);
  await ann.online();
  ann.say('u1', 'Thanks, Kristen.');
  await until(() => ann.received.length === 1);
  dropConnections();
  await until(() => relay.clients.size === 0);
  ann.say('u1', 'Thanks, Kirsten.');
  await until(() => ann.received.length === 2);
  assert.deepEqual(ann.earlier, [], 'on coming back, the page does not see the old version');
  assert.deepEqual(texts(ann.received), ['u1: Thanks, Kristen.', 'u1: Thanks, Kirsten.']);
  ann.client.leave();
});

test('what is said while joining again comes after what was said during the outage', { timeout: 20_000 }, async () => {
  const ann = new Speaker(newCode());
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

test('everyone sees when something was said, also those who come later', { timeout: 20_000 }, async () => {
  const room = newCode();
  const [ann, ben] = [new Speaker(room, 'Ann'), new Speaker(room, 'Ben')];
  await Promise.all([ann.online(), ben.online()]);
  const at = Date.UTC(2026, 11, 29, 6, 30);
  const said = [at, undefined, 1e20, 'half past six' as unknown as number]; // people can send what they like
  said.forEach((at, i) => ann.client.caption({ id: `u${i}`, text: `sentence ${i}`, final: true, lang: 'en', at }));
  await until(() => ben.received.length === said.length);
  assert.deepEqual(ben.received.map((c) => c.at), [at, undefined, undefined, undefined]);
  const cat = new Speaker(room, 'Cat');
  await cat.online();
  assert.equal(cat.earlier[0]?.at, at);
  for (const { client } of [ann, ben, cat]) client.leave();
});

test('the page can create a room and ask about one, and learns why if it cannot', async (t) => {
  const { code, languages } = await createRoom(['ko', 'ja']);
  assert.equal(problemWith(code), '');
  assert.deepEqual(languages, ['ko', 'ja']);
  assert.deepEqual(await findRoom(code), { code, languages });
  assert.equal(await findRoom(newCode()), undefined);

  const { id, seal } = await roomKeys(newCode());
  t.mock.method(rooms, 'find', () => seal(['xx', 'yy'], PURPOSE.languages));
  await assert.rejects(findRoom(newCode()), /Try reloading/, 'another room');
  assert.match(id, LIMITS.roomPattern);
});

/** Here, all of them share the storage of one tab, which would make them the same person when they come back. */
const asOthers = (t: TestContext) => t.mock.method(sessionStorage, 'getItem', () => undefined);

test('several people can edit the list of terms at the same time', { timeout: 20_000 }, async (t) => {
  asOthers(t);
  const { code } = await createRoom(['en', 'ja'], ['Tabtitles', 'Kubernets']);
  const [ann, ben] = [new Speaker(code, 'Ann'), new Speaker(code, 'Ben')];
  await until(() => ann.terms.length === 2 && ben.terms.length === 2);
  ann.client.terms([...ann.terms, 'CS2'], false);
  ben.client.terms(['Tabtitles', 'Kubernetes'], false);
  const all = ['CS2', 'Kubernetes', 'Tabtitles'];
  const know = (...people: Speaker[]) => until(() => people.every(({ terms }) => terms.toSorted().join() === all.join()));
  await know(ann, ben);

  // Also what was typed during an outage, on both sides.
  dropConnections();
  await until(() => relay.clients.size === 0);
  ann.client.terms([...ann.terms, 'WebGPU'], true);
  ben.client.terms(ben.terms.filter((term) => term !== 'CS2'), true);
  all.splice(0, 3, 'Kubernetes', 'Tabtitles', 'WebGPU');
  await know(ann, ben);
  const cat = new Speaker(code, 'Cat');
  await know(cat);

  // The last one before leaving gets through as well.
  cat.client.terms([...cat.terms, 'Zoe'], true);
  cat.client.leave();
  all.push('Zoe');
  await know(ann, ben);
  for (const { client } of [ann, ben]) client.leave();
});

test('only names get through, whatever the browser of somebody else sends', { timeout: 20_000 }, async () => {
  const { code } = await createRoom(['en', 'ja'], ['Tabtitles']);
  const ann = new Speaker(code, 'Ann');
  await until(() => ann.terms.length === 1);
  const { id, seal } = await roomKeys(code);
  const room = (await rooms.open(id, ''))!;
  const send = async (list: unknown, edits: number) => room.setTerms({ terms: await seal(list, PURPOSE.terms), edits });
  await send(['Tabtitles', 'approved = rejected', '<|en|>', 7, { b: 1 }, 'x'.repeat(5000), ...Array(1000).fill('Ben').map((name, i) => name + i)], 0);
  await until(() => ann.terms.length > 1);
  assert.equal(ann.terms.length, LIMITS.terms);
  assert.ok(ann.terms.every((term) => /^[\w ]+$/.test(term) && term.length <= LIMITS.term), String(ann.terms));
  for (const [i, list] of ['not a list', null, { length: 3 }].entries()) await send(list, i + 1);
  ann.client.terms(['Kubernetes'], false);
  await until(() => ann.terms.join() === 'Kubernetes');
  ann.client.leave();
});

test('the list survives a restart of the server, even if the first one to come back did not know it', { timeout: 20_000 }, async (t) => {
  asOthers(t);
  const { code } = await createRoom(['en', 'ja'], ['Tabtitles']);
  const ann = new Speaker(code, 'Ann');
  await until(() => ann.terms.length === 1);
  const { id } = await roomKeys(code);
  const restarted = new Rooms();
  await restarted.create(id, await (await roomKeys(code)).seal(['en', 'ja'], PURPOSE.languages));
  t.mock.method(rooms, 'open', restarted.open.bind(restarted));
  dropConnections();
  const ben = new Speaker(code, 'Ben');
  await until(() => ben.terms.length === 1);
  assert.deepEqual(ben.terms, ['Tabtitles']);
  assert.deepEqual(ann.terms, ['Tabtitles']);
  for (const { client } of [ann, ben]) client.leave();
});

test('the server never sees the code, nor anything that somebody says', { timeout: 20_000 }, async () => {
  traffic = '';
  const { code } = await createRoom(['en', 'ja'], ['Tabtitles']);
  const [ann, ben] = [new Speaker(code, 'Annabel'), new Speaker(code, 'Benedict')];
  await Promise.all([ann.online(), ben.online()]);
  ann.client.terms(['Tabtitles', 'Kubernetes'], false);
  await until(() => ben.terms.length === 2);
  await until(() => ann.people.length === 2 && ben.people.length === 2);
  assert.deepEqual(ann.people.map((p) => p.name).sort(), ['Annabel', 'Benedict']);
  ann.say('u1', 'Nobody else knows.', '誰も知りません。');
  await until(() => ben.received.length === 1);
  const [{ name, text, translation, lang, final }] = ben.received as [Caption];
  assert.deepEqual([name, text, translation, lang, final], ['Annabel', 'Nobody else knows.', '誰も知りません。', 'en', true]);

  const cat = new Speaker(code, 'Catherine');
  await cat.online();
  assert.deepEqual(cat.earlier.map((c) => [c.name, c.text]), [['Annabel', 'Nobody else knows.']], 'also the history');
  for (const { client } of [ann, ben, cat]) client.leave();

  const { id } = await roomKeys(code);
  assert.ok(traffic.includes(id));
  const decoded = traffic.replace(/[A-Za-z0-9+/]{40,}=*/g, (part) => part + Buffer.from(part, 'base64').toString());
  for (const secret of [code, code.replaceAll('-', ''), 'Annabel', 'Benedict', 'Catherine', 'Nobody', '誰も', '"en"', 'Tabtitles', 'Kubernetes']) {
    assert.ok(!decoded.includes(secret), secret);
  }
});

test('the longest texts in any script still get through', { timeout: 20_000 }, async () => {
  const ann = new Speaker(newCode(), '😀'.repeat(50));
  await ann.online();
  const long = '😀"'.repeat(1000);
  ann.say('u1', long, long);
  await until(() => ann.received.length === 1);
  const [{ name, text, translation }] = ann.received as [Caption];
  assert.deepEqual([name, text, translation].map((s) => [...s!].length), [40, 1000, 1000]);
  ann.client.leave();
});

test('what a tab plays is somebody of its own in the room, and the same one when it comes back', { timeout: 20_000 }, async () => {
  const room = newCode();
  const ann = new Speaker(room, 'Ann');
  await ann.online();
  const listen = async (name: string) => {
    const tab = new Speaker(room, name, 'sound');
    await tab.online();
    return tab;
  };
  let tab = await listen(nameOfSound('Ann', 'tab'));
  await until(() => ann.people.length === 2);
  assert.deepEqual(ann.people.map(({ id, name }) => [id, name]), [[ann.you, 'Ann'], [tab.you, "Ann's tab"]]);
  const [, { color, id }] = ann.people as [Person, Person];
  assert.notEqual(color, ann.people[0]!.color);
  tab.client.caption({ id: 'sound-1', text: 'Good morning.', final: true, lang: 'en', voice: 1 });
  await until(() => ann.received.length === 1);
  assert.deepEqual([ann.received[0]!.speaker, ann.received[0]!.name, ann.received[0]!.color], [id, "Ann's tab 2", color]);

  // Now it is an app. The page does not wait until the other connection is closed.
  tab.client.leave();
  tab = await listen(nameOfSound('Ann', 'app'));
  await until(() => ann.people.at(-1)?.name === "Ann's app");
  assert.deepEqual(ann.people.map((person) => [person.id, person.color]), [[ann.you, ann.people[0]!.color], [id, color]]);
  tab.client.leave();
  await until(() => ann.people.length === 1);
  ann.client.leave();
});

test('what was sealed for one place cannot be opened in another', async () => {
  const [ours, theirs] = await Promise.all([roomKeys(newCode()), roomKeys(newCode())]);
  assert.notEqual(ours.id, theirs.id);
  const sealed = await ours.seal({ text: 'yes' }, PURPOSE.caption('ann', 'u1'));
  assert.deepEqual(await ours.open(sealed, PURPOSE.caption('ann', 'u1')), { text: 'yes' });
  assert.equal(await ours.open(sealed, PURPOSE.caption('ben', 'u1')), undefined, 'said by somebody else');
  assert.equal(await theirs.open(sealed, PURPOSE.caption('ann', 'u1')), undefined, 'another room');
  const changed = sealed.slice(0, 30) + (sealed[30] === 'A' ? 'B' : 'A') + sealed.slice(31);
  assert.equal(await ours.open(changed, PURPOSE.caption('ann', 'u1')), undefined);
  assert.equal(await ours.open('not base64!', PURPOSE.name), undefined);

  const again = await ours.seal({ text: 'yes' }, PURPOSE.caption('ann', 'u1'));
  assert.notEqual(again, sealed, 'nobody can see that it is the same text');
  assert.equal((await ours.seal('a longer one', PURPOSE.name)).length, (await ours.seal('short', PURPOSE.name)).length);
});

test('the keys of a code stay the same, or people with an older page would be alone in the room', async () => {
  assert.equal((await roomKeys('k7mq-x2fp-9rtd')).id, '1482c4caeecf2d0ace65fecaeec1a3de');
});

test('codes can be typed in many ways, and mistakes are explained', () => {
  assert.match(newCode(), /^[2-9b-z]{4}-[2-9b-z]{4}-[2-9b-z]{4}$/);
  for (const typed of ['k7mqx2fp9rtd', ' K7MQ X2FP 9RTD ', 'Ｋ７ＭＱ　ｘ２ｆｐー９ｒｔｄ', 'k٧mq-x٢fp-٩rtd']) {
    assert.equal(tidyCode(typed), 'k7mq-x2fp-9rtd');
  }
  assert.equal(problemWith('k7mq-x2fp-9rtd'), '');
  assert.match(problemWith(tidyCode('k7mq-x2fp-9rt')), /12 letters and digits, but this has 11/);
  assert.match(problemWith(tidyCode('会議室')), /but this has 0/);
  assert.match(problemWith(tidyCode('k0mq-x2fp-9rtd')), /never contain “0”/);
});
