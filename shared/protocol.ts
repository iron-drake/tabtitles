// Messages between the browser and the relay server: JSON text frames on one WebSocket at /ws.
// Only text travels here, and the server cannot read it. Audio never leaves the speaker's browser.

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
  /** When they began to say it, in milliseconds since 1970, by the clock of their device. */
  at?: number;
  /** Somebody else at the same microphone: 1 is the second person, and so on. */
  voice?: number;
}

/** What the others at somebody's microphone are called: "Ben 2", "Ben 3". */
export const nameOfVoice = (name: string, voice = 0) => (voice ? `${name} ${voice + 1}` : name);

/** What people can listen to besides their microphone. */
export type Origin = 'tab' | 'app' | 'computer';

/** What that is called, because it is somebody of its own in the room: "Ben's tab". Short enough for a number behind it. */
export const nameOfSound = (name: string, from: Origin) => `${clean(name, 25) || NOBODY}'s ${from}`;
export const isSound = (name: string) => /'s (tab|app|computer)$/.test(name);

/** What the speaker's browser knows about a caption. The server and the room's key add the rest. */
export type OwnCaption = Pick<Caption, 'id' | 'text' | 'final' | 'lang' | 'translation' | 'at' | 'voice'>;

// ---- What the server sees ----

/** Encrypted by `src/room-keys.ts`, in base64. The server has no key for it. */
export type Sealed = string;

export type SealedPerson = Omit<Person, 'name'> & { name: Sealed };

/** The content is a `CaptionContent`. Without one, the caption is empty. */
export type SealedCaption = Pick<Caption, 'id' | 'speaker' | 'color' | 'final'> & { content?: Sealed };

export type OwnSealedCaption = Omit<SealedCaption, 'speaker' | 'color'>;

export type CaptionContent = Pick<Caption, 'name' | 'text' | 'lang' | 'translation' | 'at' | 'voice'>;

/** The names and terms to expect in a room, and how often this list has been changed. */
export interface SealedTerms {
  terms: Sealed;
  edits: number;
}

/** What each of them is sealed for. */
export const PURPOSE = {
  name: 'name',
  languages: 'languages',
  terms: 'terms',
  caption: (speaker: string, id: string) => `caption ${speaker} ${id}`,
} as const;

/** `room` is the id that browsers make from the code. They never send the code itself. */
export type ClientMessage =
  /** Opens a new room with these two languages, and the names and terms to expect in it. */
  | { type: 'create'; room: string; languages: Sealed; terms?: Sealed }
  /** Asks about a room without joining it. */
  | { type: 'find'; room: string }
  /**
   * The two `languages` and the `terms` are those that the browser remembers. They only count if the server knows nothing
   * about the room, for example because it was restarted.
   */
  | { type: 'join'; room: string; name: Sealed; token?: string; languages: Sealed; terms?: Sealed }
  /**
   * Changes the list. `edits` says which one this was made from. If somebody else was faster, the server ignores it, and
   * the browser has to put both changes together.
   */
  | ({ type: 'terms' } & SealedTerms)
  | { type: 'mic'; mic: MicState }
  | ({ type: 'caption' } & OwnSealedCaption)
  | { type: 'pong' };

export type ServerMessage =
  /** The answer to `create` and `find`. Nothing in it means that there is no such room. */
  | { type: 'room'; found?: { languages: Sealed } }
  | {
      type: 'welcome';
      you: string;
      token: string;
      languages: Sealed;
      /** Missing if nobody has ever made a list. */
      terms?: Sealed;
      edits: number;
      people: SealedPerson[];
      captions: SealedCaption[];
    }
  /** Somebody has changed the list. Whoever did it gets this too. */
  | ({ type: 'terms' } & SealedTerms)
  | { type: 'people'; people: SealedPerson[] }
  | { type: 'caption'; caption: SealedCaption }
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
  /** Of base64. Enough for two texts of that length in any script, and a name. */
  content: 12_000,
  /** The same for a name alone, or the two languages. */
  label: 600,
  /** In the list of a room, and the characters in each of them. */
  terms: 300,
  term: 50,
  /** So long can the whole list be as JSON in UTF-8, or it does not fit into `content`. */
  termsBytes: 8900,
  roomPattern: /^[0-9a-f]{32}$/,
} as const;

/** What somebody is called who has not typed a name. */
export const NOBODY = 'Guest';

/** Collapses control characters and whitespace, and cuts to `max` characters without splitting one. */
export function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return text.length <= max ? text : [...text].slice(0, max).join('').trim();
}
