// Connection to the relay server. Reconnects by itself, and makes sure that finished captions
// spoken during an outage still arrive, and changes to the list of terms. Encrypts what the server passes on, and checks
// what others have sent.

import { isLanguage, isPair, type Pair } from '../shared/languages.ts';
import {
  CLOSE,
  LIMITS,
  NOBODY,
  PURPOSE,
  clean,
  nameOfVoice,
  type Caption,
  type ClientMessage,
  type MicState,
  type CaptionContent,
  type OwnCaption,
  type Person,
  type SealedCaption,
  type SealedPerson,
  type ServerMessage,
} from '../shared/protocol.ts';
import { newCode, roomKeys, type RoomKeys } from './room-keys.ts';
import { isSameList, merge, newestTerms, tidyTerms } from './term-list.ts';

export interface RoomEvents {
  welcome(room: { you: string; languages: Pair; people: Person[]; captions: Caption[] }): void;
  people(people: Person[]): void;
  caption(caption: Caption): void;
  /** The list of names and terms, with what people here and elsewhere have changed. */
  terms(terms: string[]): void;
  /** `ended` explains why there will be no further attempts. */
  offline(ended?: string): void;
}

/** The server sends something at least every 20 s, so this much silence means a dead connection. */
const SILENCE_MS = 45_000;
/** Nobody waits longer than this in front of a button. */
const ANSWER_MS = 5000;
/** Somebody who has not typed for so long has probably finished a word. */
const TYPING_MS = 1000;

const ENDED: Record<number, string> = {
  [CLOSE.REPLACED]: 'You joined this room in another tab.',
  [CLOSE.ROOM_FULL]: 'This room is full, or the server has no space for another room.',
  [CLOSE.BAD_MESSAGE]: 'The server did not understand this page. Try reloading it.',
};

const NEWER_ROOM = 'This page does not know the languages of this room. Try reloading it.';

const connect = () => new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);

/** Other reasons than a bad connection for not getting an answer. */
const REFUSED: Record<number, string> = {
  [CLOSE.ROOM_FULL]: 'There are too many new rooms at the moment. Try again in a minute.',
  [CLOSE.BAD_MESSAGE]: ENDED[CLOSE.BAD_MESSAGE]!,
  1011: 'The server cannot look up rooms at the moment. Try again in a minute.',
};

export interface FoundRoom {
  code: string;
  languages: Pair;
}

/** Opens a new room. Rejects with a message for people. */
export async function createRoom(languages: Pair, terms: readonly string[] = []): Promise<FoundRoom> {
  const code = newCode();
  const { id, seal } = await roomKeys(code);
  await ask({
    type: 'create',
    room: id,
    languages: await seal(languages, PURPOSE.languages),
    terms: terms.length ? await seal(newestTerms(terms), PURPOSE.terms) : undefined,
  });
  return { code, languages };
}

/** Asks about a room without joining it. Undefined if there is none with this code. Rejects with a message for people. */
export async function findRoom(code: string): Promise<FoundRoom | undefined> {
  const { id, open } = await roomKeys(code);
  const found = await ask({ type: 'find', room: id });
  if (!found) return undefined;
  const languages = await open(found.languages, PURPOSE.languages);
  if (!isPair(languages)) throw new Error(NEWER_ROOM);
  return { code, languages };
}

type Answer = Extract<ServerMessage, { type: 'room' }>['found'];

function ask(question: Extract<ClientMessage, { type: 'create' | 'find' }>): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const socket = connect();
    const giveUp = (why = 'The server does not answer. Check your internet connection and try again.') => {
      clearTimeout(timer);
      reject(new Error(why)); // has no effect after an answer
      socket.close();
    };
    const timer = setTimeout(giveUp, ANSWER_MS);
    socket.onopen = () => socket.send(JSON.stringify(question));
    socket.onmessage = ({ data }) => {
      resolve(JSON.parse(data).found);
      giveUp();
    };
    socket.onclose = ({ code }) => giveUp(REFUSED[code]);
  });
}

export class RoomClient {
  #room: string;
  #name: string;
  #tokenKey: string;
  /** Those that this tab remembers, and after the first welcome those that the room really has. */
  #languages: Pair;
  #events: RoomEvents;
  #socket: WebSocket | null = null;
  #welcomed = false;
  #attempts = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #mic: MicState = 'off';
  /** Finished captions that the server has not sent back yet. */
  #unconfirmed = new Map<string, OwnCaption>();
  /** The list of terms as people want it here, and as everyone has it. */
  #terms: string[] = [];
  #shared: { terms: string[]; edits: number } = { terms: [], edits: 0 };
  #typing: ReturnType<typeof setTimeout> | undefined;
  /** Until there is an answer, nobody knows what the next change would be made from. */
  #isChanging = false;
  /** Encrypting and decrypting take a moment each, but everything has to stay in order. */
  #outgoing = Promise.resolve();
  #incoming = Promise.resolve();
  #you = '';

  /** `room` is its code. One page can be there several times, as different people, if it gives them a `role` each. */
  constructor(room: string, name: string, languages: Pair, events: RoomEvents, role = '') {
    this.#room = room;
    this.#name = name;
    // The token identifies this tab to the server, so that a reload or reconnect is not a new person.
    this.#tokenKey = `token:${room}${role && `:${role}`}`;
    this.#languages = languages;
    this.#events = events;
    this.#connect();
    addEventListener('online', this.#reconnectNow);
  }

  caption({ text, translation, ...others }: OwnCaption): void {
    // The same clean-up as on arrival, so that we recognise our caption when it comes back.
    const caption = {
      ...others,
      text: clean(text, LIMITS.text),
      translation: clean(translation, LIMITS.text) || undefined,
      voice: others.voice || undefined, // as it comes back
    };
    const { id, final } = caption;
    if (final) this.#unconfirmed.set(id, caption);
    // Before the welcome, sentences from an outage are still waiting here, and they have to go first.
    if (this.#welcomed) this.#sendCaption(caption);
  }

  mic(mic: MicState): void {
    if (mic === this.#mic) return;
    this.#mic = mic;
    this.#send({ type: 'mic', mic });
  }

  /** Changes the list for everyone, a moment after somebody has stopped typing, or right away if that is certain. */
  terms(terms: string[], isTyping: boolean): void {
    this.#terms = newestTerms(terms);
    clearTimeout(this.#typing);
    if (isTyping) this.#typing = setTimeout(this.#sendTerms, TYPING_MS);
    else this.#sendTerms();
  }

  leave(): void {
    this.terms(this.#terms, false);
    removeEventListener('online', this.#reconnectNow);
    clearTimeout(this.#timer);
    const socket = this.#socket;
    this.#socket = null;
    void this.#outgoing.then(() => socket?.close(1000)); // after what is still being encrypted
  }

  #connect(): void {
    const socket = connect();
    this.#socket = socket;
    this.#welcomed = false;
    this.#isChanging = false;
    this.#expectMessage();
    socket.onopen = () => {
      const token = sessionStorage.getItem(this.#tokenKey) ?? undefined;
      this.#send(async ({ id, seal }) => ({
        type: 'join',
        room: id,
        name: await seal(this.#name, PURPOSE.name),
        token,
        languages: await seal(this.#languages, PURPOSE.languages),
        terms: this.#terms.length ? await seal(this.#terms, PURPOSE.terms) : undefined,
      }));
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.#socket) return;
      this.#expectMessage();
      this.#inOrder(socket, async () => this.#read(JSON.parse(data), await roomKeys(this.#room)));
    };
    // After the messages that came before it.
    socket.onclose = ({ code }) => this.#inOrder(socket, async () => () => this.#lost(ENDED[code]));
  }

  #inOrder(socket: WebSocket, read: () => Promise<() => void>): void {
    this.#incoming = this.#incoming.then(async () => {
      try {
        const act = await read();
        if (socket === this.#socket) act(); // or it was closed in the meantime
      } catch (error) {
        console.error('A message could not be handled.', error); // must not hold up the next ones
      }
    });
  }

  /** Decrypts a message. Returns what to do about it. */
  async #read(message: ServerMessage, keys: RoomKeys): Promise<() => void> {
    switch (message.type) {
      case 'welcome': {
        const languages = await keys.open(message.languages, PURPOSE.languages);
        if (!isPair(languages)) return () => this.#lost(NEWER_ROOM);
        const people = await readPeople(message.people, keys);
        const captions = await Promise.all(message.captions.map((caption) => readCaption(caption, keys)));
        const terms = await readTerms(message.terms, keys);
        return () => {
          this.#welcome({ ...message, languages, people, captions: captions.filter((caption) => !!caption) });
          // No list at all does not mean that somebody has deleted ours. After a restart of the server, the first one to
          // come back may not have known it.
          if (!terms) this.#shared.terms = [];
          this.#follow(terms ?? [], message.edits);
        };
      }
      case 'terms': {
        const terms = await readTerms(message.terms, keys);
        return () => this.#follow(terms ?? this.#shared.terms, message.edits);
      }
      case 'people': {
        const people = await readPeople(message.people, keys);
        return () => this.#events.people(people);
      }
      case 'caption': {
        const caption = await readCaption(message.caption, keys);
        return () => {
          if (!caption) return;
          this.#confirm(caption);
          // Our own sentence as it was before we corrected it. The new version is on its way.
          if (caption.speaker === this.#you && caption.final && this.#unconfirmed.has(caption.id)) return;
          this.#events.caption(caption);
        };
      }
      case 'ping':
        return () => this.#send({ type: 'pong' });
      default:
        return () => {};
    }
  }

  #welcome(room: Parameters<RoomEvents['welcome']>[0] & { token: string }): void {
    this.#welcomed = true;
    this.#attempts = 0;
    this.#you = room.you;
    this.#languages = room.languages;
    sessionStorage.setItem(this.#tokenKey, room.token);
    room.captions.forEach((caption) => this.#confirm(caption));
    // Of our own sentences the server may only have the part from before the connection broke.
    const captions = room.captions.filter(
      ({ speaker, final, id }) => speaker !== this.#you || (final && !this.#unconfirmed.has(id)),
    );
    this.#events.welcome({ ...room, captions });
    if (this.#mic !== 'off') this.#send({ type: 'mic', mic: this.#mic });
    for (const caption of this.#unconfirmed.values()) this.#sendCaption(caption);
  }

  /** The list has been changed, here or by somebody else. If both, it puts that together, and sends it again. */
  #follow(terms: string[], edits: number): void {
    this.#terms = newestTerms(merge(this.#shared.terms, this.#terms, terms));
    this.#shared = { terms, edits };
    this.#isChanging = false;
    this.#events.terms(this.#terms);
    this.#typing ??= setTimeout(this.#sendTerms, TYPING_MS); // not right away, or two people could go on like this for ever
  }

  #sendTerms = (): void => {
    this.#typing = undefined;
    const terms = this.#terms;
    const { edits } = this.#shared;
    if (!this.#welcomed || this.#isChanging || isSameList(terms, this.#shared.terms)) return;
    this.#isChanging = true;
    this.#send(async ({ seal }) => ({ type: 'terms', terms: await seal(terms, PURPOSE.terms), edits }));
  };

  #confirm({ id, speaker, text, final, translation, voice }: Caption): void {
    const ours = this.#unconfirmed.get(id);
    const isSame = text === ours?.text && translation === ours.translation && voice === ours.voice;
    if (final && speaker === this.#you && isSame) this.#unconfirmed.delete(id);
  }

  #sendCaption({ id, text, final, lang, translation, at, voice }: OwnCaption): void {
    const content: CaptionContent = { name: nameOfVoice(this.#name, voice), text, lang, translation, at, voice };
    const purpose = PURPOSE.caption(this.#you, id);
    this.#send(async ({ seal }) => ({ type: 'caption', id, final, content: text ? await seal(content, purpose) : undefined }));
  }

  /** In the order of the calls, and only on the connection of that moment. */
  #send(message: ClientMessage | ((keys: RoomKeys) => Promise<ClientMessage>)): void {
    const socket = this.#socket;
    this.#outgoing = this.#outgoing.then(async () => {
      try {
        const ready = typeof message === 'function' ? await message(await roomKeys(this.#room)) : message;
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ready));
      } catch (error) {
        if (socket && socket === this.#socket) this.#lost((error as Error).message); // no encryption here at all
      }
    });
  }

  #expectMessage(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#lost(), SILENCE_MS);
  }

  #lost(ended?: string): void {
    clearTimeout(this.#timer);
    const socket = this.#socket;
    this.#socket = null;
    socket?.close();
    this.#events.offline(ended);
    if (ended) return removeEventListener('online', this.#reconnectNow);
    const delay = Math.min(10_000, 500 * 2 ** this.#attempts++) * (0.5 + Math.random() / 2);
    this.#timer = setTimeout(() => this.#connect(), delay);
  }

  #reconnectNow = (): void => {
    if (this.#socket) return;
    clearTimeout(this.#timer);
    this.#connect();
  };
}

/** Whoever has the code can send anything, so nothing in it is certain, except that the server has not changed it. */
async function readCaption({ content, ...caption }: SealedCaption, { open }: RoomKeys): Promise<Caption | undefined> {
  if (!content) return { ...caption, name: '', text: '', lang: '' };
  const said = (await open(content, PURPOSE.caption(caption.speaker, caption.id))) as Record<string, unknown> | null | undefined;
  if (!said) return undefined;
  return {
    ...caption,
    name: nameOf(said.name),
    text: clean(said.text, LIMITS.text),
    lang: isLanguage(said.lang) ? said.lang : '',
    translation: clean(said.translation, LIMITS.text) || undefined,
    at: isTime(said.at) ? said.at : undefined,
    voice: isVoice(said.voice) ? said.voice : undefined,
  };
}

/** Undefined if there is no list, or none that was made in this room. */
async function readTerms(terms: string | undefined, { open }: RoomKeys): Promise<string[] | undefined> {
  const list = terms && (await open(terms, PURPOSE.terms));
  return list ? newestTerms(tidyTerms(list)) : undefined;
}

/** Or `Date` throws. */
const isTime = (value: unknown): value is number => typeof value === 'number' && Math.abs(value) <= 8.64e15;

const isVoice = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0 && Number(value) < 100;

const readPeople = (people: SealedPerson[], { open }: RoomKeys): Promise<Person[]> =>
  Promise.all(people.map(async (person) => ({ ...person, name: nameOf(await open(person.name, PURPOSE.name)) })));

const nameOf = (value: unknown) => clean(value, LIMITS.name) || NOBODY;
