// Cuts a stream of audio frames into utterances, given how likely each frame is to be speech.
// Speech models invent words when fed silence or noise, so only audio that comes out of here
// is ever transcribed. A pause does not end an utterance, because people think while they speak.
// Whether they had finished a sentence only shows when they go on, see sentences.ts.

export const SAMPLE_RATE = 16_000;
/** Samples per frame: the window size the Silero voice detector requires, 32 ms. */
export const FRAME = 512;

const frames = (ms: number) => Math.round((ms / 1000) * (SAMPLE_RATE / FRAME));

/** At or above this a frame is speech; below QUIET it is not; in between, nothing changes. */
const SPEECH = 0.5;
const QUIET = 0.35;
/** Audio kept from before speech was noticed, so that soft first sounds are not cut off. */
const PRE_ROLL = frames(320);
/** Less speech than this is a click. A quick "yes" can be as short as 0.1 s. */
const MIN_SPEECH = frames(100);
/** After this much quiet they may have finished: worth decoding early. */
const PAUSE = frames(200);
/** Shorter ones than this belong to normal speech. */
const SHORT_PAUSE = frames(260);
/** People pause for so long between two sentences, or when they are looking for a word. */
const LONG_PAUSE = frames(800);
/** After this much quiet the utterance is over, finished or not. */
const END = frames(3000);
/** People who go on and on without finishing a sentence get cut at their longest pause, or else at any point. */
const MAX = frames(20_000);
/** How often a growing utterance is offered for interim captions, once there is enough to go by. */
const SNAPSHOT_EVERY = frames(500);
const FIRST_SNAPSHOT = frames(1000);

export type SegmentEvent =
  /** So many samples ago. */
  | { type: 'start'; utterance: number; samples: number }
  /** The utterance so far. When `paused`, `end` follows with the same audio unless speech resumes. */
  | { type: 'snapshot'; utterance: number; audio: Float32Array; pauses: Pause[]; paused: boolean }
  /** Nobody has said anything for a while, but the utterance may still go on. */
  | { type: 'quiet'; utterance: number }
  | { type: 'resumed'; utterance: number }
  | { type: 'end'; utterance: number; audio: Float32Array; pauses: Pause[] }
  | { type: 'discard'; utterance: number };

/** A pause after which they went on. Only the first and last bit of the quiet is in the audio. */
export interface Pause {
  /** The length of the audio before it, which is that of the snapshot taken then. */
  samples: number;
  /** How long it was. */
  quiet: number;
}

/** What the page answers when a sentence was finished before a pause. */
export interface Cut {
  utterance: number;
  samples: number;
}

export const isLong = ({ quiet }: Pause) => quiet >= LONG_PAUSE * FRAME;
/** How long it took to say so much, with the quiet that was left out. */
export const duration = (samples: number, pauses: readonly Pause[]) =>
  pauses.reduce((sum, { quiet }) => sum + Math.max(0, quiet - (PAUSE + PRE_ROLL) * FRAME), samples);

interface Heard {
  frame: Float32Array;
  probability: number;
}

export class Segmenter {
  #utterance = 0;
  #speaking = false;
  /** The utterance so far, with the first bit of the quiet after it. Between two of them, what may become the pre-roll. */
  #heard: Heard[] = [];
  /** The last bit of a longer quiet: the pre-roll of whatever comes next. */
  #waiting: Heard[] = [];
  #pauses: Pause[] = [];
  /** Frames since the last speech. */
  #quiet = 0;
  #saidQuiet = false;
  #untilSnapshot = 0;

  push(frame: Float32Array, probability: number): SegmentEvent[] {
    const heard = { frame, probability };
    if (!this.#speaking) {
      this.#heard.push(heard);
      if (probability >= SPEECH) return [this.#start()];
      if (this.#heard.length > PRE_ROLL) this.#heard.shift();
      return [];
    }

    const events: SegmentEvent[] = [];
    this.#untilSnapshot--;
    if (probability >= SPEECH) {
      if (this.#quiet) events.push(...this.#goOn());
    } else if (this.#quiet || probability < QUIET) {
      this.#quiet++;
    }
    if (this.#quiet <= PAUSE) this.#heard.push(heard);
    else if (this.#waiting.push(heard) > PRE_ROLL) this.#waiting.shift();

    if (this.#quiet === PAUSE && this.#isClick()) this.#forgetClick();
    else if (this.#quiet === PAUSE || (!this.#quiet && this.#untilSnapshot <= 0 && !this.#isClick())) events.push(this.#snapshot());
    if (this.#quiet >= END || (this.#quiet >= LONG_PAUSE && this.#isClick())) return [...events, this.#end()];
    if (this.#quiet >= LONG_PAUSE && !this.#saidQuiet) {
      this.#saidQuiet = true;
      events.push({ type: 'quiet', utterance: this.#utterance });
    }
    if (!this.#quiet && this.#heard.length >= MAX) events.push(...this.#split());
    return events;
  }

  /** Comes a moment after the words that have shown it. By then, the utterance may have ended for another reason. */
  cut({ utterance, samples }: Cut): SegmentEvent[] {
    if (utterance !== this.#utterance || !this.#pauses.some((pause) => pause.samples === samples)) return [];
    const events = this.#cutAt(samples / FRAME);
    if (this.#quiet >= PAUSE) events.push(this.#snapshot());
    return events;
  }

  /** Ends the current utterance now, for example because the microphone was turned off. */
  flush(): SegmentEvent[] {
    const events = this.#speaking ? [this.#end()] : [];
    this.#heard = [];
    return events;
  }

  #start(): SegmentEvent {
    this.#speaking = true;
    this.#saidQuiet = false;
    this.#untilSnapshot = FIRST_SNAPSHOT - this.#heard.length;
    const samples = duration((this.#heard.length + Math.max(0, this.#quiet - PAUSE)) * FRAME, this.#pauses);
    return { type: 'start', utterance: ++this.#utterance, samples };
  }

  #snapshot(): SegmentEvent {
    this.#untilSnapshot = SNAPSHOT_EVERY;
    const audio = join(this.#heard.map(({ frame }) => frame));
    return { type: 'snapshot', utterance: this.#utterance, audio, pauses: [...this.#pauses], paused: this.#quiet >= PAUSE };
  }

  #goOn(): SegmentEvent[] {
    if (this.#quiet >= SHORT_PAUSE) {
      const pause = { samples: this.#heard.length * FRAME, quiet: this.#quiet * FRAME };
      this.#pauses.push(pause);
      this.#untilSnapshot = isLong(pause) ? FIRST_SNAPSHOT - PRE_ROLL : SNAPSHOT_EVERY;
    }
    this.#heard.push(...this.#waiting);
    this.#waiting = [];
    this.#quiet = 0;
    if (!this.#saidQuiet) return [];
    this.#saidQuiet = false;
    return [{ type: 'resumed', utterance: this.#utterance }];
  }

  /** Whether there was too little speech since the last pause to be a word. */
  #isClick(): boolean {
    const since = this.#heard.slice((this.#pauses.at(-1)?.samples ?? 0) / FRAME);
    return since.filter(({ probability }) => probability >= SPEECH).length < MIN_SPEECH;
  }

  /** As if the last pause had gone on all the time. Without one, the utterance began with the click. */
  #forgetClick(): void {
    const last = this.#pauses.pop();
    if (!last) return;
    const quiet = last.quiet / FRAME;
    const since = this.#heard.splice(last.samples / FRAME);
    this.#quiet = quiet + since.length - Math.min(PRE_ROLL, quiet - PAUSE);
    this.#waiting = since.slice(-PRE_ROLL);
  }

  #end(): SegmentEvent {
    const spoken = this.#heard.filter(({ probability }) => probability >= SPEECH).length;
    const audio = join(this.#heard.map(({ frame }) => frame));
    const pauses = this.#pauses;
    this.#speaking = this.#saidQuiet = false;
    this.#heard = this.#waiting;
    this.#waiting = [];
    this.#pauses = [];
    this.#quiet = 0;
    return spoken < MIN_SPEECH
      ? { type: 'discard', utterance: this.#utterance }
      : { type: 'end', utterance: this.#utterance, audio, pauses };
  }

  /** Too long without the end of a sentence: cut at the longest pause, or at the least speech-like moment. */
  #split(): SegmentEvent[] {
    const late = this.#pauses.filter(({ samples }) => samples >= (MAX / 2) * FRAME);
    if (late.length) return this.#cutAt(late.reduce((a, b) => (b.quiet > a.quiet ? b : a)).samples / FRAME);
    let cut = Math.floor(MAX / 2);
    for (let i = cut; i < this.#heard.length; i++) {
      if (this.#heard[i]!.probability < this.#heard[cut]!.probability) cut = i;
    }
    return this.#cutAt(cut);
  }

  /** Ends the utterance after so many frames, and begins a new one with the rest. */
  #cutAt(length: number): SegmentEvent[] {
    const audio = join(this.#heard.splice(0, length).map(({ frame }) => frame));
    const pauses = this.#pauses.filter(({ samples }) => samples < audio.length);
    this.#pauses = this.#pauses
      .filter(({ samples }) => samples > audio.length)
      .map(({ samples, quiet }) => ({ samples: samples - audio.length, quiet }));
    const end: SegmentEvent = { type: 'end', utterance: this.#utterance, audio, pauses };
    const start = this.#start();
    this.#untilSnapshot = 0;
    return [end, start];
  }
}

export function join(parts: Float32Array[]): Float32Array {
  const joined = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}
