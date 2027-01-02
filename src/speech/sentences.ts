// Somebody stops talking for a moment. Have they finished a sentence, or are they looking for a word? The models put a
// full stop at the end of almost everything they hear, so it only shows when people go on: then the model writes down the
// words before and after the pause together, and there is a full stop between them, or there is none.

import type { Language } from '../../shared/languages.ts';
import { withoutLastWord } from './clean-text.ts';
import { SAMPLE_RATE, isLong, type Pause } from './segmenter.ts';
import type { Transcript } from './serve.ts';

/** With so much audio, it begins to take long. Then sentences are finished as well if they end with a short pause. */
export const LONG_SAMPLES = 8 * SAMPLE_RATE;
/** A slow device cannot hear more than this again and again, so it cuts longer sentences at a pause. */
const HURRY_SAMPLES = 12 * SAMPLE_RATE;
/** After so much more, the words around a pause do not change any more. */
const ENOUGH_SAMPLES = 2 * SAMPLE_RATE;

/** `draft` if better now than perfect. `before` is the language that they have just spoken, if that is known here. */
export type Hear = (audio: Float32Array, draft: boolean, before?: Language) => Promise<Transcript>;

/** What to read. */
export interface Piece {
  audio: Float32Array;
  pauses: readonly Pause[];
  /** They are still talking. Otherwise, the audio ends with a pause. */
  draft: boolean;
  /** This device is slow. */
  hurry: boolean;
  /** Somebody else has gone on after this pause. */
  cut?: Pause;
}

export interface Reading extends Transcript {
  /** The text only goes up to this pause, because a sentence ended there. */
  until?: Pause;
  /** What came after that. */
  rest?: Transcript;
}

/** What is known about one utterance while it grows. */
export class Sentences {
  /** What they said up to a pause, by the length of the audio before it. */
  #texts = new Map<number, Transcript>();
  /** Pauses in the middle of a sentence, by the same. */
  #inside = new Set<number>();
  /** After these they go on in the same language. */
  #same = new Set<number>();

  /** `known` if it was already heard as a part of another one: how much audio, and the text. */
  constructor(known?: readonly [number, Transcript]) {
    if (known) this.#texts.set(...known);
  }

  /** Making sure whether a sentence has ended takes a moment, so `show` already gets what is known before that. */
  async read({ audio, pauses, draft, hurry, cut: other }: Piece, hear: Hear, show: (soFar: Transcript) => void): Promise<Reading> {
    const known = this.#texts.get(audio.length);
    if (known && !draft && !other) return known;
    const last = pauses.findLast(({ samples }) => this.#texts.has(samples));
    if (hurry && last && audio.length > HURRY_SAMPLES) return { ...this.#texts.get(last.samples)!, until: last };
    // Mid-speech, the audio stops halfway through the last word and the model guesses the rest of it.
    const sure = (transcript: Transcript) => {
      const { text, heard } = transcript;
      return draft ? { text: withoutLastWord(text, heard.language), heard } : transcript;
    };
    const upTo = async ({ samples }: Pause) => {
      const text = this.#texts.get(samples) ?? (await hear(audio.subarray(0, samples), false));
      this.#texts.set(samples, text);
      return text;
    };

    if (other) {
      const before = await upTo(other);
      const after = await hear(audio.subarray(other.samples), draft, before.heard.language);
      return after.text ? { ...before, until: other, rest: sure(after) } : before;
    }

    const pause = pauses.findLast((pause) => isLong(pause) && !this.#inside.has(pause.samples));
    let after: Transcript | undefined;
    if (pause) {
      const before = await upTo(pause);
      if (!before.text || !this.#same.has(pause.samples)) {
        after = await hear(audio.subarray(pause.samples), draft, before.heard.language);
        if (!after.text) return before; // only a noise so far
        if (!before.text) return { ...before, until: pause, rest: sure(after) };
        if (after.heard.language === before.heard.language) {
          this.#same.add(pause.samples);
          show(together(before, sure(after)));
        } else if (draft && !after.heard.clear) return before;
      }
    } else if (draft && audio.length > LONG_SAMPLES) {
      // To keep up with them, only what is new. At the next pause, everything is heard again.
      if (last) {
        const before = await upTo(last);
        return together(before, sure(await hear(audio.subarray(last.samples), draft, before.heard.language)));
      }
    }

    const whole = await hear(audio, draft);
    const { language } = whole.heard;
    /** If a sentence ended at this pause. */
    const cutAt = async (pause: Pause): Promise<Reading | undefined> => {
      const before = await upTo(pause);
      if (!mayEndWith(before.text, whole.text, language)) return undefined;
      after ??= await hear(audio.subarray(pause.samples), draft, language);
      const seam = findSeam(whole.text, before.text, after.text, language);
      return seam?.isEnd ? { ...before, until: pause, rest: sure(restOf(whole, seam.at)) } : undefined;
    };
    let cut: Reading | undefined;
    if (pause) {
      const before = await upTo(pause);
      // Given two languages at once, a model may leave one of them out.
      const isOther = after && after.heard.language !== before.heard.language && after.heard.clear;
      if (isOther && !contains(whole.text, before.text, after!.text, language)) return { ...before, until: pause, rest: sure(after!) };
      cut = await cutAt(pause);
      if (!draft || audio.length - pause.samples >= ENOUGH_SAMPLES) this.#inside.add(pause.samples);
    } else if (audio.length > LONG_SAMPLES) {
      const ends = endsOf(whole.text, language);
      const [nearest] = pauses
        .filter(({ samples }) => !this.#inside.has(samples) && audio.length - samples >= ENOUGH_SAMPLES)
        .map((pause) => ({ pause, far: Math.min(...ends.map((end) => Math.abs(end - pause.samples / audio.length))) }))
        .filter(({ far }) => far < 0.2)
        .toSorted((a, b) => a.far - b.far);
      if (nearest) {
        show(sure(whole));
        cut = await cutAt(nearest.pause);
        this.#inside.add(nearest.pause.samples);
      }
    }
    if (cut) return cut;
    if (!draft) this.#texts.set(audio.length, whole);
    return sure(whole);
  }
}

/** Everything from a position on. */
function restOf({ text, heard, doubts }: Transcript, at: number): Transcript {
  const rest = text.slice(at).trim();
  const from = text.length - text.slice(at).trimStart().length;
  const moved = doubts?.filter((doubt) => doubt.from >= from).map((doubt) => ({ from: doubt.from - from, to: doubt.to - from }));
  return { text: rest, heard, doubts: moved };
}

const UNSPACED: readonly Language[] = ['ja', 'zh', 'th'];

/** Nobody knows yet whether the first one was a whole sentence. The full stop at its end does not mean that. */
function together({ text, heard }: Transcript, after: Transcript): Transcript {
  if (!after.text) return { text, heard };
  return { heard, text: `${text.replace(/[.。]$/u, '')}${UNSPACED.includes(heard.language) ? '' : ' '}${after.text}` };
}

interface Word {
  letters: string;
  /** Where the next one begins. */
  to: number;
  /** The last one of a sentence. */
  isLast: boolean;
}

const FULL_STOP = /(?<!\.\.)[.?!。？！؟।]["'”“’»）)」』]*$/u;

/** Without spaces, every character counts as a word. In Thai, a space is what ends a sentence. */
function wordsOf(text: string, language: Language): Word[] {
  const words: Word[] = [];
  for (const { 0: part, index } of text.matchAll(UNSPACED.includes(language) ? /./gsu : /\S+/g)) {
    const letters = part.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '');
    const to = index + part.length;
    const isLast = (language === 'th' ? /\s/ : FULL_STOP).test(part);
    const last = words.at(-1);
    if (letters) words.push({ letters, to, isLast });
    else if (last) Object.assign(last, { to, isLast: last.isLast || isLast });
  }
  return words;
}

/** The longest beginning of `whole` that is most like `part`: how many words it has, and how many of them are different. */
function find(part: Word[], whole: Word[]): { words: number; wrong: number } {
  let row = [0, ...whole.map((_, i) => i + 1)];
  for (const [i, { letters }] of part.entries()) {
    const next = [i + 1];
    for (const [k, other] of whole.entries()) {
      next.push(Math.min(row[k + 1]! + 1, next[k]! + 1, row[k]! + Number(letters !== other.letters)));
    }
    row = next;
  }
  const wrong = Math.min(...row);
  return { words: row.lastIndexOf(wrong), wrong };
}

export interface Seam {
  /** Where the second part begins. */
  at: number;
  /** A sentence ends there. */
  isEnd: boolean;
}

/**
 * Finds the end of `before` and the beginning of `after` in a text with both. Undefined if they are not clearly there, or
 * if there is a word between them which neither of them has. It would be lost.
 */
export function findSeam(whole: string, before: string, after: string, language: Language): Seam | undefined {
  const words = wordsOf(whole, language);
  const [one, two] = [wordsOf(before, language), wordsOf(after, language)];
  const start = find(one, words);
  const end = find(two.reverse(), words.toReversed());
  const isClear = start.wrong <= one.length * 0.4 && end.wrong <= two.length * 0.4;
  const last = words[words.length - end.words - 1];
  return isClear && last && end.words && start.words + end.words >= words.length ? { at: last.to, isEnd: last.isLast } : undefined;
}

/** Whether `whole` has most of the words of both parts. */
export function contains(whole: string, before: string, after: string, language: Language): boolean {
  const start = wordsOf(before, language);
  const words = wordsOf(whole, language);
  const found = find(start, words);
  const rest = new Set(words.slice(found.words).map(({ letters }) => letters));
  const end = wordsOf(after, language);
  return found.wrong <= start.length / 2 && end.filter(({ letters }) => rest.has(letters)).length >= end.length / 2;
}

/** Whether there is the end of a sentence at the end of `before` or next to it, if there is more in `whole`. */
function mayEndWith(before: string, whole: string, language: Language): boolean {
  const words = wordsOf(whole, language);
  const { words: length } = find(wordsOf(before, language), words);
  return words.slice(0, -1).some(({ isLast }, i) => isLast && Math.abs(i + 1 - length) <= 2);
}

/** Where sentences end in a text, apart from the last one: 0 is the beginning, and 1 the end of it. */
function endsOf(text: string, language: Language): number[] {
  const words = wordsOf(text, language);
  return words.slice(0, -1).flatMap(({ isLast }, i) => (isLast ? [(i + 1) / words.length] : []));
}
