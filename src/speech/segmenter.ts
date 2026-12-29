// Cuts a stream of audio frames into utterances, given how likely each frame is to be speech.
// Speech models invent words when fed silence or noise, so only audio that comes out of here
// is ever transcribed.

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
/** After this much quiet the utterance is probably over: worth decoding early. */
const PAUSE = frames(200);
/** After this much quiet it is over. */
const END = frames(800);
/** If its text stops in the middle of a sentence, they get more time, because they may be looking for a word. */
const END_MID_SENTENCE = frames(2000);
/** People who talk without stopping get cut at shorter pauses, and in the end at any point. */
const LONG = frames(8_000);
const END_WHEN_LONG = frames(260);
const MAX = frames(20_000);
/** How often a growing utterance is offered for interim captions, once there is enough to go by. */
const SNAPSHOT_EVERY = frames(500);
const FIRST_SNAPSHOT = frames(1000);

export type SegmentEvent =
  /** So many samples of it have already been heard. */
  | { type: 'start'; utterance: number; samples: number }
  /** The utterance so far. When `paused`, `end` follows with the same audio unless speech resumes. */
  | { type: 'snapshot'; utterance: number; audio: Float32Array; paused: boolean }
  | { type: 'end'; utterance: number; audio: Float32Array }
  | { type: 'discard'; utterance: number };

/** The answer to a paused snapshot whose text stops in the middle of a sentence. */
export interface MidSentence {
  utterance: number;
  samples: number;
}

export class Segmenter {
  #utterance = 0;
  #speaking = false;
  #frames: Float32Array[] = [];
  #probabilities: number[] = [];
  /** Index of the first quiet frame since the last speech frame, or -1 during speech. */
  #quietFrom = -1;
  /** We know that the text up to this pause stops in the middle of a sentence. */
  #midSentence = false;
  #sinceSnapshot = 0;

  push(frame: Float32Array, probability: number): SegmentEvent[] {
    this.#frames.push(frame);
    this.#probabilities.push(probability);

    if (!this.#speaking) {
      if (probability >= SPEECH) return [this.#start()];
      if (this.#frames.length > PRE_ROLL) this.#drop(1);
      return [];
    }

    if (probability >= SPEECH) {
      this.#quietFrom = -1;
      this.#midSentence = false;
    } else if (probability < QUIET && this.#quietFrom < 0) {
      this.#quietFrom = this.#frames.length - 1;
    }

    const quiet = this.#quietFrom < 0 ? 0 : this.#frames.length - this.#quietFrom;
    const long = this.#frames.length - quiet > LONG;
    const enough = long ? END_WHEN_LONG : this.#midSentence ? END_MID_SENTENCE : END;
    if (quiet >= enough) return [this.#end()];
    if (this.#frames.length >= MAX) return this.#split();

    this.#sinceSnapshot++;
    const paused = quiet === PAUSE;
    const due = quiet === 0 && this.#sinceSnapshot >= SNAPSHOT_EVERY && this.#frames.length >= FIRST_SNAPSHOT;
    if ((paused || due) && this.#spokenFrames() >= MIN_SPEECH) {
      this.#sinceSnapshot = 0;
      return [{ type: 'snapshot', utterance: this.#utterance, audio: join(this.#frames), paused }];
    }
    return [];
  }

  /** Comes a moment after the snapshot, when they may already have gone on. */
  goesOn({ utterance, samples }: MidSentence): void {
    const atThisPause = this.#quietFrom >= 0 && samples === (this.#quietFrom + PAUSE) * FRAME;
    if (utterance === this.#utterance && atThisPause) this.#midSentence = true;
  }

  /** Ends the current utterance now, for example because the microphone was turned off. */
  flush(): SegmentEvent[] {
    const events = this.#speaking ? [this.#end()] : [];
    this.#drop(this.#frames.length);
    return events;
  }

  #start(): SegmentEvent {
    this.#speaking = true;
    this.#quietFrom = -1;
    this.#midSentence = false;
    this.#sinceSnapshot = 0;
    return { type: 'start', utterance: ++this.#utterance, samples: this.#frames.length * FRAME };
  }

  #end(): SegmentEvent {
    // Cut where the "paused" snapshot was taken, so that its transcription can be reused as final.
    const cut = this.#quietFrom < 0 ? this.#frames.length : Math.min(this.#frames.length, this.#quietFrom + PAUSE);
    const spoken = this.#spokenFrames();
    const audio = join(this.#frames.slice(0, cut));
    this.#speaking = false;
    this.#drop(Math.max(cut, this.#frames.length - PRE_ROLL));
    return spoken < MIN_SPEECH
      ? { type: 'discard', utterance: this.#utterance }
      : { type: 'end', utterance: this.#utterance, audio };
  }

  /** No pause in a long time: cut at the least speech-like moment of the last half. */
  #split(): SegmentEvent[] {
    let cut = Math.floor(MAX / 2);
    for (let i = cut; i < this.#probabilities.length; i++) {
      if (this.#probabilities[i]! < this.#probabilities[cut]!) cut = i;
    }
    const audio = join(this.#frames.slice(0, cut));
    const end: SegmentEvent = { type: 'end', utterance: this.#utterance, audio };
    this.#drop(cut);
    return [end, this.#start()];
  }

  #spokenFrames(): number {
    return this.#probabilities.filter((p) => p >= SPEECH).length;
  }

  #drop(count: number): void {
    this.#frames.splice(0, count);
    this.#probabilities.splice(0, count);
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
