// Messages between the browser and the relay server: JSON text frames on one WebSocket at /ws.
// Only text travels here. Audio never leaves the speaker's browser.

import type { Pair } from './languages.ts';

export type MicState = 'off' | 'loading' | 'listening' | 'speaking';

export interface Person {
  id: string;
  name: string;
  /** Index into the UI's speaker colours, assigned by the server so everyone sees the same ones. */
  color: number;
  mic: MicState;
}

export interface Caption {
  /** Chosen by the speaker's browser; unique together with `speaker`. */
  id: string;
  speaker: string;
  /** Copied from the speaker so the caption still reads correctly after they leave. */
  name: string;
  color: number;
  /** An empty final caption means "that was not speech after all": remove it. */
  text: string;
  final: boolean;
  /** Language of the text, also for fonts and screen readers. */
  lang: string;
  /** The text in the other language of the room. Follows a moment after the text itself. */
  translation?: string;
}

/** What the speaker's browser knows about a caption. The server adds the rest. */
export type OwnCaption = Pick<Caption, 'id' | 'text' | 'final' | 'lang' | 'translation'>;

export type ClientMessage =
  /** Opens a new room with these two languages. The answer says which code the server gave it. */
  | { type: 'create'; languages: Pair }
  /** Asks about a room without joining it. */
  | { type: 'find'; room: string }
  /**
   * The two `languages` come from the invite link. They only count if the server knows nothing about the room, for
   * example because it was restarted.
   */
  | { type: 'join'; room: string; name: string; token?: string; languages: Pair }
  | { type: 'mic'; mic: MicState }
  | ({ type: 'caption' } & OwnCaption)
  | { type: 'pong' };

export type ServerMessage =
  /** The answer to `create` and `find`. Nothing in it means that there is no such room. */
  | { type: 'room'; found?: { code: string; languages: Pair } }
  | { type: 'welcome'; you: string; token: string; languages: Pair; people: Person[]; captions: Caption[] }
  | { type: 'people'; people: Person[] }
  | { type: 'caption'; caption: Caption }
  | { type: 'ping' };

/** WebSocket close codes. The browser reconnects by itself after any others. */
export const CLOSE = {
  BAD_MESSAGE: 4000,
  /** The same browser session joined again, for example from a duplicated tab. */
  REPLACED: 4001,
  ROOM_FULL: 4002,
  /** The one the browser does come back after, with the captions that did not get through. */
  TOO_FAST: 4003,
} as const;

export const LIMITS = {
  name: 40,
  text: 1000,
  roomPattern: /^[a-z0-9-]{4,40}$/,
} as const;

/** Collapses control characters and whitespace, and cuts to `max` characters without splitting one. */
export function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return text.length <= max ? text : [...text].slice(0, max).join('').trim();
}
