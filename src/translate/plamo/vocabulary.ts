// Takes a text apart into the pieces that PLaMo knows, and puts its answers together from them. Of all ways to do that, it
// takes the one whose pieces are most common together. As in `tokenization_plamo.py`, which belongs to the model.

import type { Head } from './gguf.ts';

/** Kinds of pieces in the file. */
const NORMAL = 1;
const BYTE = 6;
/** What it costs to write a character byte by byte, because there is no piece with it. */
const BYTE_BY_BYTE = 10_000_000;
/** The same character many times, or several spaces, always stand for themselves. */
const MANY = /(.)\1{3,}| {2,}/gu;

export class Vocabulary {
  #texts: string[];
  #numbers = new Map<string, number>();
  #costs: Float64Array;
  /** The number of the piece for each byte. */
  #bytes: number[] = [];
  #ofByte = new Map<number, number>();
  /** In characters. */
  #longest = 1;

  constructor({ facts }: Pick<Head, 'facts'>) {
    this.#texts = facts.get('tokenizer.ggml.tokens') as string[];
    const scores = facts.get('tokenizer.ggml.scores') as number[];
    const kinds = facts.get('tokenizer.ggml.token_type') as number[];
    this.#costs = Float64Array.from(scores, (score) => -Math.round(score * 1e4));
    for (const [number, text] of this.#texts.entries()) {
      if (kinds[number] === BYTE) {
        const byte = parseInt(text.slice(3, 5), 16); // from "<0xE3>"
        this.#bytes[byte] = number;
        this.#ofByte.set(number, byte);
      } else if (kinds[number] === NORMAL) { // the others are signs for the model, which nobody can write in a text
        this.#numbers.set(text, number);
        this.#longest = Math.max(this.#longest, [...text].length);
      }
    }
  }

  of = (text: string): number[] => {
    const pieces: number[] = [];
    let at = 0;
    for (const { 0: many, index } of text.matchAll(MANY)) {
      pieces.push(...this.#split(text.slice(at, index)), ...this.#split(many));
      at = index + many.length;
    }
    return [...pieces, ...this.#split(text.slice(at))];
  };

  /** From the end to the beginning: what comes after a piece does not depend on it. */
  #split(text: string): number[] {
    const characters = [...text];
    const costs = new Float64Array(characters.length + 1);
    const best: { length: number; piece?: number }[] = [];
    for (let i = characters.length - 1; i >= 0; i--) {
      costs[i] = Infinity;
      for (let length = Math.min(this.#longest, characters.length - i); length > 0; length--) {
        const piece = this.#numbers.get(characters.slice(i, i + length).join(''));
        const cost = (piece === undefined ? (length > 1 ? Infinity : BYTE_BY_BYTE) : this.#costs[piece]!) + costs[i + length]!;
        if (cost >= costs[i]!) continue;
        costs[i] = cost;
        best[i] = { length, piece };
      }
    }
    const pieces: number[] = [];
    for (let i = 0; i < characters.length; i += best[i]!.length) {
      const { piece } = best[i]!;
      if (piece !== undefined) pieces.push(piece);
      else for (const byte of new TextEncoder().encode(characters[i])) pieces.push(this.#bytes[byte]!);
    }
    return pieces;
  }

  text(pieces: readonly number[]): string {
    const encoder = new TextEncoder();
    const bytes = pieces.flatMap((piece) => this.#ofByte.get(piece) ?? [...encoder.encode(this.#texts[piece])]);
    return new TextDecoder().decode(Uint8Array.from(bytes));
  }
}
