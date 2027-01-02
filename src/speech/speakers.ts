// Who speaks in an utterance? Somebody else can go on after any pause, so each piece between two pauses is heard for itself.

import { SAMPLE_RATE, type Pause } from './segmenter.ts';
import { Voices } from './voices.ts';

/** What is known about a piece. */
interface Piece {
  seconds: number;
  /** Its number among the voices, as soon as the model has heard it. */
  voice?: number;
}

/** Something that was said, by its name. */
interface Said {
  pieces: Piece[];
  who: number;
}

/** So much of each piece is quiet, from before and after the speech. */
const QUIET_SECONDS = 0.55;
/** Less than this says nothing about a voice. */
const SHORTEST_SECONDS = 0.3;
/** More does not make it any clearer, and takes longer. With 3 s, it was a little worse. */
const LONGEST_SAMPLES = 4 * SAMPLE_RATE;
/** In somebody who has not made a pause yet, this is enough for a first guess. */
const GUESS_SAMPLES = 2 * SAMPLE_RATE;
/**
 * With less than this, nobody else goes on after a pause, or one person's sentence could be torn apart. In over 1,200 pauses
 * in meetings, that never happened, and of the real changes it finds four in ten. The others have only said a word or two.
 */
const CERTAIN = { seconds: 0.5, lead: 0.15 };
/** So many captions can still get another name. */
const MOST_SAID = 200;
/** So many pieces can wait for a model that is not loaded yet, or too slow. */
const MOST_WAITING = 20;

/** Hears whose voice it is. The people at the microphone and those in another tab share it, because it takes up memory. */
export class VoiceModel {
  #worker: Worker | undefined;
  /** What to do with its answers, in this order. */
  #waiting: ((voice: Float32Array) => void)[] = [];
  #broken = false;

  get isBusy(): boolean {
    return this.#waiting.length > 0;
  }

  hear(audio: Float32Array, then: (voice: Float32Array) => void): void {
    if (this.#broken || this.#waiting.length >= MOST_WAITING) return;
    this.#worker ??= this.#start();
    this.#waiting.push(then);
    const part = audio.slice(0, LONGEST_SAMPLES);
    this.#worker.postMessage(part, [part.buffer]);
  }

  #start(): Worker {
    const worker = new Worker(new URL('./voices.worker.ts', import.meta.url), { type: 'module', name: 'voices' });
    worker.onmessage = ({ data }: MessageEvent<Float32Array>) => this.#waiting.shift()!(data);
    // Then everything is said by one person, as without it.
    worker.onerror = ({ message }) => {
      console.warn('Voices cannot be told apart.', message);
      this.close();
    };
    return worker;
  }

  close(): void {
    this.#broken = true;
    this.#worker?.terminate();
    this.#waiting = [];
  }
}

export class Speakers {
  #model: VoiceModel;
  #voices = new Voices();
  #pieces = new Map<string, Piece>();
  /** The first guesses, until the whole piece is there. */
  #guesses = new Map<string, number>();
  #said = new Map<string, Said>();
  /** Who has spoken last. */
  #last = 0;

  /** It was somebody else who has said this. */
  onchange = (_id: string, _who: number) => {};
  /** The model has heard another piece. */
  onheard = () => {};

  constructor(model: VoiceModel) {
    this.#model = model;
  }

  /** Call with every new version of an utterance. `isWhole` if the last piece of it is complete, too. */
  listen(audio: Float32Array, pauses: readonly Pause[], isWhole: boolean): void {
    const parts = split(audio, pauses);
    for (const part of isWhole ? parts : parts.slice(0, -1)) {
      const key = keyOf(part);
      const seconds = part.length / SAMPLE_RATE - QUIET_SECONDS;
      if (this.#pieces.has(key)) continue;
      const piece: Piece = { seconds: Math.max(0, seconds) };
      this.#pieces.set(key, piece);
      if (seconds >= SHORTEST_SECONDS) this.#model.hear(part, (voice) => this.#add(piece, voice));
    }
    const growing = parts.at(-1)!;
    const beginning = growing.subarray(0, GUESS_SAMPLES);
    const key = keyOf(beginning);
    if (isWhole || growing.length < GUESS_SAMPLES || this.#guesses.has(key) || this.#model.isBusy) return;
    this.#guesses.set(key, this.#last);
    this.#model.hear(beginning, (voice) => {
      this.#guesses.set(key, (this.#last = this.#voices.guess(voice, GUESS_SAMPLES / SAMPLE_RATE - QUIET_SECONDS / 2)));
    });
  }

  /** Who has said the most of it: 0 is the first person. With an `id`, `onchange` is called if that turns out to be wrong. */
  who(audio: Float32Array, pauses: readonly Pause[], id?: string): number {
    const parts = split(audio, pauses);
    const pieces = parts.flatMap((part) => this.#pieces.get(keyOf(part)) ?? []);
    const who = this.#most(pieces) ?? this.#guesses.get(keyOf(parts.at(-1)!.subarray(0, GUESS_SAMPLES))) ?? this.#last;
    if (id !== undefined) {
      this.#said.set(id, { pieces, who });
      const [oldest] = this.#said.keys();
      if (this.#said.size > MOST_SAID) this.#said.delete(oldest!);
    }
    return who;
  }

  /** The first pause after which somebody else has gone on. */
  change(audio: Float32Array, pauses: readonly Pause[]): Pause | undefined {
    let before: Piece | undefined;
    for (const [i, part] of split(audio, pauses).entries()) {
      const piece = this.#pieces.get(keyOf(part));
      if (piece?.voice === undefined || piece.seconds < CERTAIN.seconds || this.#voices.lead(piece.voice) < CERTAIN.lead) continue;
      if (before && this.#voices.who(before.voice!) !== this.#voices.who(piece.voice)) return pauses[i - 1];
      before = piece;
    }
    return undefined;
  }

  #most(pieces: readonly Piece[]): number | undefined {
    const seconds = new Map<number, number>();
    for (const { voice, seconds: more } of pieces) {
      if (voice === undefined) continue;
      const who = this.#voices.who(voice);
      seconds.set(who, (seconds.get(who) ?? 0) + more);
    }
    return [...seconds].toSorted((a, b) => b[1] - a[1])[0]?.[0];
  }

  #add(piece: Piece, voice: Float32Array): void {
    piece.voice = this.#voices.add(voice, piece.seconds);
    this.#last = this.#voices.who(piece.voice);
    for (const [id, said] of this.#said) {
      const who = this.#most(said.pieces) ?? said.who;
      if (who === said.who) continue;
      said.who = who;
      this.onchange(id, who);
    }
    this.onheard();
  }
}

/** What was said between the pauses. */
function split(audio: Float32Array, pauses: readonly Pause[]): Float32Array[] {
  const ends = [...pauses.map(({ samples }) => samples).filter((samples) => samples < audio.length), audio.length];
  return ends.map((end, i) => audio.subarray(ends[i - 1] ?? 0, end));
}

/** The same pieces come again and again while an utterance grows. */
function keyOf(audio: Float32Array): string {
  let sum = 0;
  for (let i = 0; i < audio.length; i += 101) sum += audio[i]! * (i + 1);
  return `${audio.length} ${sum}`;
}
