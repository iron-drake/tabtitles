// Connection to the relay server. Reconnects by itself, and makes sure that finished captions
// spoken during an outage still arrive.

import type { Pair } from '../shared/languages.ts';
import {
  CLOSE,
  LIMITS,
  clean,
  type Caption,
  type ClientMessage,
  type MicState,
  type OwnCaption,
  type ServerMessage,
} from '../shared/protocol.ts';

export interface RoomEvents {
  welcome(message: Extract<ServerMessage, { type: 'welcome' }>): void;
  people(people: Extract<ServerMessage, { type: 'people' }>['people']): void;
  caption(caption: Caption): void;
  /** `ended` explains why there will be no further attempts. */
  offline(ended?: string): void;
}

/** The server sends something at least every 20 s, so this much silence means a dead connection. */
const SILENCE_MS = 45_000;
/** Nobody waits longer than this in front of a button. */
const ANSWER_MS = 5000;

const ENDED: Record<number, string> = {
  [CLOSE.REPLACED]: 'You joined this room in another tab.',
  [CLOSE.ROOM_FULL]: 'This room is full, or the server has no space for another room.',
  [CLOSE.BAD_MESSAGE]: 'The server did not understand this page. Try reloading it.',
};

const connect = () => new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);

/** Other reasons than a bad connection for not getting an answer. */
const REFUSED: Record<number, string> = {
  [CLOSE.ROOM_FULL]: 'There are too many new rooms at the moment. Try again in a minute.',
  [CLOSE.BAD_MESSAGE]: ENDED[CLOSE.BAD_MESSAGE]!,
  1011: 'The server cannot look up codes at the moment. Use the invite link, or try again in a minute.',
};

/** Opens a room, or asks about one, without joining it. Rejects with a message for people. */
export function ask(question: Extract<ClientMessage, { type: 'create' | 'find' }>): Promise<Extract<ServerMessage, { type: 'room' }>['found']> {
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
  /** Those in the invite link, and after the first welcome those that the room really has. */
  #languages: Pair;
  #events: RoomEvents;
  #socket: WebSocket | null = null;
  #welcomed = false;
  #attempts = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #mic: MicState = 'off';
  /** Finished captions that the server has not sent back yet. */
  #unconfirmed = new Map<string, OwnCaption>();
  #you = '';

  constructor(room: string, name: string, languages: Pair, events: RoomEvents) {
    this.#room = room;
    this.#name = name;
    this.#languages = languages;
    this.#events = events;
    this.#connect();
    addEventListener('online', this.#reconnectNow);
  }

  caption({ id, text, final, lang, translation }: OwnCaption): void {
    // The same clean-up as on the server, so that we recognise our caption when it comes back.
    const caption = { id, text: clean(text, LIMITS.text), final, lang, translation: clean(translation, LIMITS.text) || undefined };
    if (final) this.#unconfirmed.set(id, caption);
    // Before the welcome, sentences from an outage are still waiting here, and they have to go first.
    if (this.#welcomed) this.#send({ type: 'caption', ...caption });
  }

  mic(mic: MicState): void {
    if (mic === this.#mic) return;
    this.#mic = mic;
    this.#send({ type: 'mic', mic });
  }

  leave(): void {
    removeEventListener('online', this.#reconnectNow);
    clearTimeout(this.#timer);
    const socket = this.#socket;
    this.#socket = null;
    socket?.close(1000);
  }

  // The token identifies this tab to the server, so that a reload or reconnect is not a new person.
  get #tokenKey(): string {
    return `token:${this.#room}`;
  }

  #connect(): void {
    const socket = connect();
    this.#socket = socket;
    this.#welcomed = false;
    this.#expectMessage();
    socket.onopen = () => {
      const token = sessionStorage.getItem(this.#tokenKey) ?? undefined;
      this.#send({ type: 'join', room: this.#room, name: this.#name, token, languages: this.#languages });
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.#socket) return;
      this.#expectMessage();
      this.#receive(JSON.parse(data));
    };
    socket.onclose = ({ code }) => {
      if (socket === this.#socket) this.#lost(ENDED[code]);
    };
  }

  #receive(message: ServerMessage): void {
    switch (message.type) {
      case 'welcome': {
        this.#welcomed = true;
        this.#attempts = 0;
        this.#you = message.you;
        this.#languages = message.languages;
        sessionStorage.setItem(this.#tokenKey, message.token);
        message.captions.forEach((caption) => this.#confirm(caption));
        // Of our own sentences the server may only have the part from before the connection broke.
        const captions = message.captions.filter(
          ({ speaker, final, id }) => speaker !== this.#you || (final && !this.#unconfirmed.has(id)),
        );
        this.#events.welcome({ ...message, captions });
        if (this.#mic !== 'off') this.#send({ type: 'mic', mic: this.#mic });
        for (const caption of this.#unconfirmed.values()) this.#send({ type: 'caption', ...caption });
        break;
      }
      case 'people':
        this.#events.people(message.people);
        break;
      case 'caption':
        this.#confirm(message.caption);
        this.#events.caption(message.caption);
        break;
      case 'ping':
        this.#send({ type: 'pong' });
        break;
    }
  }

  #confirm({ id, speaker, text, final, translation }: Caption): void {
    const ours = this.#unconfirmed.get(id);
    if (final && speaker === this.#you && text === ours?.text && translation === ours.translation) this.#unconfirmed.delete(id);
  }

  #send(message: ClientMessage): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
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
