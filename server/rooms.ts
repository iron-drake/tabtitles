// Room state: who is here, and the recent captions, which are forgotten soon after the last person leaves.
// Knows nothing about WebSockets, so it can be tested without a network. Names, languages and texts are encrypted, and
// only the browsers have the keys.

import { createHash, randomBytes } from 'node:crypto';
import {
  CLOSE,
  type MicState,
  type OwnSealedCaption,
  type Sealed,
  type SealedCaption,
  type SealedPerson,
  type SealedTerms,
  type ServerMessage,
} from '../shared/protocol.ts';

/** Including empty ones. If there are more, the one that has been empty for the longest time has to go. */
const MAX_ROOMS = 1000;
/** For the whole server, so that a script cannot fill the store. */
const NEW_ROOMS_PER_MINUTE = 10;
const NEW_ROOMS_AT_ONCE = 60;
const MAX_PEOPLE = 30;
/** Captions replayed to someone who joins late. */
const HISTORY = 200;
/** In all of them together, or a script could fill the memory. 200 ordinary ones are shorter. */
const HISTORY_CHARACTERS = 200_000;
/** A dropped connection may come back within this time without anyone seeing the person leave. */
const RECONNECT_GRACE_MS = 8_000;
/** How long an empty room keeps its captions, so that a page refresh does not lose them. */
export const KEEP_CAPTIONS_MS = 10 * 60_000;
/** Changes are copied to the store together, so that not every sentence writes the whole history. */
const COPY_MS = 5000;
/** Everything is copied again after this time, because the captions expire in the store, and it may have been restarted. */
const COPY_AGAIN_MS = 3 * 60_000;

/** What a room needs to go on after a restart of the server. */
export interface SavedRoom {
  languages: Sealed;
  /** Names and terms to expect. */
  terms?: Sealed;
  /** Finished ones. */
  captions: SealedCaption[];
}

/** Keeps a copy of the rooms outside of this process. Without one, they are gone after a restart. */
export interface Store {
  /** Undefined if it has no such room. Rejects if it does not answer in time, which is not the same. */
  load(id: string): Promise<SavedRoom | undefined>;
  /** Has to delete the captions after so many milliseconds, unless they are saved again before that. */
  save(id: string, room: SavedRoom, keepCaptionsMs: number): Promise<void>;
}

export interface Connection {
  send(message: ServerMessage): void;
  close(code: number): void;
}

export interface Member extends SealedPerson {
  token: string;
  connection: Connection | null;
  graceTimer?: NodeJS.Timeout;
}

/** As many of the last ones as a room keeps. */
function newest(captions: SealedCaption[]): SealedCaption[] {
  let characters = 0;
  const tooMany = captions.findLastIndex(({ content = '' }) => {
    characters += content.length;
    return characters > HISTORY_CHARACTERS;
  });
  return captions.slice(Math.max(tooMany + 1, captions.length - HISTORY));
}

export class Room {
  /** Everyone who is here, or lost the connection only a moment ago. */
  #members = new Map<string, Member>();
  readonly languages: Sealed;
  #terms: Sealed | undefined;
  /** So often have the terms been changed since the room was opened here. */
  #edits = 0;
  #captions: SealedCaption[];
  /** Something has changed that has to outlive this process, or the last person has left. */
  #onChange: () => void;
  #forget: NodeJS.Timeout | undefined;
  #emptySince = performance.now();

  constructor({ languages, terms, captions }: SavedRoom, onChange: () => void) {
    this.languages = languages;
    this.#terms = terms;
    this.#captions = captions;
    this.#onChange = onChange;
    this.#forgetSoon();
  }

  get saved(): SavedRoom {
    return { languages: this.languages, terms: this.#terms, captions: this.#captions.filter((caption) => caption.final) };
  }

  get empty(): boolean {
    return this.#members.size === 0;
  }

  /** How long the captions may still be kept. */
  get keepCaptionsMs(): number {
    return this.empty ? Math.max(0, KEEP_CAPTIONS_MS - (performance.now() - this.#emptySince)) : KEEP_CAPTIONS_MS;
  }

  /** Adds what the store did not deliver when the room was opened. The captions come in front. */
  restore({ terms, captions }: SavedRoom): void {
    const key = ({ speaker, id }: SealedCaption) => `${speaker}/${id}`;
    const known = new Set(this.#captions.map(key));
    this.#captions = newest([...captions.filter((caption) => !known.has(key(caption))), ...this.#captions]);
    if (terms && !this.#terms) this.setTerms({ terms, edits: this.#edits });
  }

  /** Returns null when the room is full. */
  join(connection: Connection, name: Sealed, token = randomBytes(24).toString('base64url')): Member | null {
    clearTimeout(this.#forget);
    // Derived from the token, so that whoever returns is the same person, also after a server restart.
    const id = createHash('sha256').update(token).digest('base64url').slice(0, 22);
    let member = this.#members.get(id);
    if (member) {
      clearTimeout(member.graceTimer);
      member.graceTimer = undefined;
      member.connection?.close(CLOSE.REPLACED);
      member.connection = connection;
      member.name = name;
      member.mic = 'off';
    } else {
      if (this.#members.size >= MAX_PEOPLE) return null;
      const taken = new Set([...this.#members.values()].map((m) => m.color));
      // Their earlier captions, if any, should not look as if someone else had said them.
      let color = this.#captions.findLast((caption) => caption.speaker === id)?.color ?? 0;
      if (taken.has(color)) color = 0;
      while (taken.has(color)) color++;
      member = { id, token, name, color, mic: 'off', connection };
      this.#members.set(id, member);
    }
    connection.send({
      type: 'welcome',
      you: member.id,
      token: member.token,
      languages: this.languages,
      terms: this.#terms,
      edits: this.#edits,
      people: this.people(),
      captions: this.#captions,
    });
    this.#broadcast({ type: 'people', people: this.people() }, member);
    return member;
  }

  /** `clean` means the page was closed or left on purpose, rather than the network dropping. */
  leave(member: Member, connection: Connection, clean: boolean): void {
    if (member.connection !== connection) return; // already replaced by a newer connection
    member.connection = null;
    if (clean) {
      this.#remove(member);
    } else {
      member.graceTimer = setTimeout(() => this.#remove(member), RECONNECT_GRACE_MS);
      member.graceTimer.unref();
    }
  }

  setMic(member: Member, mic: MicState): void {
    if (member.mic === mic) return;
    member.mic = mic;
    this.#broadcast({ type: 'people', people: this.people() });
  }

  /** Anyone in the room can do this. If somebody else was faster, their list is already on its way to this browser. */
  setTerms({ terms, edits }: SealedTerms): void {
    if (edits !== this.#edits) return;
    this.#terms = terms;
    this.#edits++;
    this.#broadcast({ type: 'terms', terms, edits: this.#edits });
    this.#onChange();
  }

  caption(member: Member, { id, content, final }: OwnSealedCaption): void {
    const index = this.#captions.findLastIndex((c) => c.speaker === member.id && c.id === id);
    const existing = this.#captions[index];
    // A final may replace a final: now with its translation, or because the sentence was cut short when
    // its speaker lost the connection, and they are back with the rest of it.
    if (!final && (!content || existing?.final)) return;

    const caption: SealedCaption = { id, speaker: member.id, color: member.color, final, content };
    if (existing) this.#captions.splice(index, 1, ...(content ? [caption] : []));
    else if (content) {
      this.#settle(member); // a reload or a crash may have cut off the sentence before
      this.#captions.push(caption);
    }
    this.#captions = newest(this.#captions);
    this.#broadcast({ type: 'caption', caption });
    if (final) this.#onChange();
  }

  people(): SealedPerson[] {
    return [...this.#members.values()].map(({ id, name, color, mic }) => ({ id, name, color, mic }));
  }

  #remove(member: Member): void {
    this.#members.delete(member.id);
    this.#settle(member);
    this.#broadcast({ type: 'people', people: this.people() });
    if (!this.empty) return;
    this.#emptySince = performance.now();
    this.#onChange();
    this.#forgetSoon();
  }

  #forgetSoon(): void {
    this.#forget = setTimeout(() => this.forget(), KEEP_CAPTIONS_MS);
    this.#forget.unref();
  }

  forget(): void {
    clearTimeout(this.#forget);
    this.#captions = [];
  }

  /** Whatever they were in the middle of saying is as final as it will get. */
  #settle(member: Member): void {
    for (const caption of this.#captions) {
      if (caption.speaker !== member.id || caption.final) continue;
      caption.final = true;
      this.#broadcast({ type: 'caption', caption });
    }
  }

  #broadcast(message: ServerMessage, except?: Member): void {
    for (const member of this.#members.values()) {
      if (member !== except) member.connection?.send(message);
    }
  }
}

export class Rooms {
  #rooms = new Map<string, Room>();
  #store: Store | undefined;
  /** The ids of those that have changed since they were last copied to the store. */
  #changed = new Set<string>();
  /** Those that were opened while the store did not answer. It may know more about them. */
  #unsure = new Set<string>();
  #allowance = NEW_ROOMS_AT_ONCE;
  #allowedAt = performance.now();

  constructor(store?: Store) {
    this.#store = store;
    if (!store) return;
    setInterval(() => void this.copy(), COPY_MS).unref();
    setInterval(() => void this.copy(true), COPY_AGAIN_MS).unref();
  }

  /** Opens a new room, unless there already is one with this id. Returns false if there are too many. */
  async create(id: string, languages: Sealed, terms?: Sealed): Promise<boolean> {
    if (!this.#mayOpen()) return false;
    const known = await this.find(id).catch(() => undefined);
    if (known || this.#rooms.has(id)) return true;
    const room = this.#open(id, { languages, terms, captions: [] });
    this.#hasChanged(id);
    return !!room;
  }

  /** The languages of a room, or undefined if there is no such room. Rejects if the store does not answer. */
  async find(id: string): Promise<Sealed | undefined> {
    return this.#rooms.get(id)?.languages ?? (await this.#store?.load(id))?.languages;
  }

  /**
   * The room with this id. If nobody knows it, it opens one with these languages and terms, so that open pages
   * go on after a restart. Returns null when the server is full.
   */
  async open(id: string, languages: Sealed, terms?: Sealed): Promise<Room | null> {
    let saved: SavedRoom | undefined;
    let isSure = true;
    if (!this.#rooms.has(id)) saved = await this.#store?.load(id).catch(() => void (isSure = false));
    const existing = this.#rooms.get(id); // someone else may have been faster
    if (existing) return existing;
    if (!isSure) this.#unsure.add(id);
    // Made up, or very old. Without a store, it can also be one from before a restart, and they all come back at once.
    else if (this.#store && !saved && !this.#mayOpen()) return null;
    return this.#open(id, saved ?? { languages, terms, captions: [] });
  }

  #mayOpen(): boolean {
    const now = performance.now();
    const earned = ((now - this.#allowedAt) / 60_000) * NEW_ROOMS_PER_MINUTE;
    this.#allowance = Math.min(NEW_ROOMS_AT_ONCE, this.#allowance + earned);
    this.#allowedAt = now;
    if (this.#allowance < 1) return false;
    this.#allowance--;
    return true;
  }

  #hasChanged(id: string): void {
    if (this.#store) this.#changed.add(id);
  }

  /** Copies what has changed to the store, or everything. Never rejects. */
  async copy(everything = false): Promise<void> {
    const ids = [...(everything ? this.#rooms.keys() : this.#changed)];
    this.#changed.clear();
    await Promise.all(
      ids.map(async (id) => {
        const room = this.#rooms.get(id);
        if (!room || !this.#store) return void this.#unsure.delete(id);
        try {
          if (this.#unsure.has(id)) {
            const saved = await this.#store.load(id);
            if (saved) room.restore(saved); // or it would be overwritten
            this.#unsure.delete(id);
          }
          await this.#store.save(id, room.saved, room.keepCaptionsMs);
        } catch {
          this.#changed.add(id); // the next time
        }
      }),
    );
  }

  #open(id: string, saved: SavedRoom): Room | null {
    if (this.#rooms.size >= MAX_ROOMS && !this.#forgetEmptyRoom()) return null;
    const room = new Room(saved, () => {
      this.#hasChanged(id);
      if (!room.empty) return;
      // To the end of the map, so that the first empty room in it is always the longest empty.
      this.#rooms.delete(id);
      this.#rooms.set(id, room);
    });
    this.#rooms.set(id, room);
    return room;
  }

  /** Makes space for a new room. Returns false when there are people in all of them. */
  #forgetEmptyRoom(): boolean {
    for (const [id, room] of this.#rooms) {
      if (!room.empty) continue;
      room.forget();
      return this.#rooms.delete(id);
    }
    return false;
  }
}
