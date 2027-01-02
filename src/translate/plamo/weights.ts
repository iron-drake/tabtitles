// Puts the numbers that PLaMo has learned where its plan looks for them, while they are read from the file of the model.
// llama.cpp writes them in another order than ONNX Runtime wants them, and some in a way that it does not know.

import { fromHalf } from '../../onnx.ts';
import { TYPES, type Tensor } from './gguf.ts';
import { BLOCK, type Layout } from './plan.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/** Read so many blocks at once. */
const PORTION = 4096;
/** All numbers that 16 bits can express. */
const WIDE = Float32Array.from({ length: 2 ** 16 }, (_, bits) => fromHalf(bits));
const half = (bytes: Uint8Array, at: number) => WIDE[bytes[at]! + 256 * bytes[at + 1]!]!;

/** `original` is the rest of a file of which `at` bytes have been read already. */
export async function arrange(original: Portions, { bytes, parts, table }: Layout): Promise<{ weights: Bytes; table: Table }> {
  const weights = new Uint8Array(bytes);
  const words = new Uint8Array(table.bytes);
  for (const part of [...parts, { tensor: table }].toSorted((a, b) => a.tensor.from - b.tensor.from)) {
    const { tensor } = part;
    await original.goTo(tensor.from);
    if (!('to' in part)) await original.read(words);
    else if (!part.bits) await original.read(weights.subarray(part.to, part.to + tensor.bytes));
    else {
      const { block, bytes: size } = Object.values(TYPES).find(({ id }) => id === tensor.type)!;
      const blocks = tensor.bytes / size;
      const scales = new Float32Array(weights.buffer, part.scales, (tensor.width * tensor.rows) / BLOCK);
      const convert = { [TYPES.fours.id]: fours, [TYPES.foursAbove.id]: foursAbove, [TYPES.sixes.id]: sixes }[tensor.type]!;
      const portion = new Uint8Array(PORTION * size);
      for (let first = 0; first < blocks; first += PORTION) {
        const some = portion.subarray(0, Math.min(PORTION, blocks - first) * size);
        await original.read(some);
        const numbers = (first * block * part.bits) / 8;
        convert(some, weights.subarray(part.to + numbers), scales.subarray((first * block) / BLOCK));
      }
    }
  }
  await original.cancel();
  return { weights, table: new Table(words, table) };
}

/** The same 4 bits, in another order: llama.cpp keeps the second half of the block in the upper ones. */
function fours(from: Uint8Array, to: Uint8Array, scales: Float32Array): void {
  for (let block = 0, at = 0, out = 0; at < from.length; block++, at += TYPES.fours.bytes, out += 16) {
    scales[block] = half(from, at);
    for (let i = 0; i < 8; i++) {
      const [one, next] = [from[at + 2 + 2 * i]!, from[at + 3 + 2 * i]!];
      to[out + i] = (one & 15) | ((next & 15) << 4);
      to[out + 8 + i] = (one >> 4) | (next & 240);
    }
  }
}

const numbers = new Float32Array(BLOCK);

function foursAbove(from: Uint8Array, to: Uint8Array, scales: Float32Array): void {
  for (let block = 0, at = 0; at < from.length; block++, at += TYPES.foursAbove.bytes) {
    const [scale, smallest] = [half(from, at), half(from, at + 2)];
    for (let i = 0; i < 16; i++) {
      const two = from[at + 4 + i]!;
      numbers[i] = (two & 15) * scale + smallest;
      numbers[16 + i] = (two >> 4) * scale + smallest;
    }
    scales[block] = eights(numbers, to.subarray(block * BLOCK, (block + 1) * BLOCK));
  }
}

/** 256 numbers: four times 128 lower bits, then the two upper bits of each, 16 scales, and one for all of them. */
function sixes(from: Uint8Array, to: Uint8Array, scales: Float32Array): void {
  for (let block = 0, at = 0; at < from.length; at += TYPES.sixes.bytes) {
    const scale = half(from, at + 208);
    for (let first = 0; first < TYPES.sixes.block; first += BLOCK, block++) {
      for (let i = 0; i < BLOCK; i++) {
        const n = first + i;
        const [part, place] = [n >> 7, n & 127]; // the two halves, and where in them
        const [quarter, which] = [place >> 5, place & 31];
        const low = (from[at + 64 * part + 32 * (quarter & 1) + which]! >> (quarter & 2 ? 4 : 0)) & 15;
        const high = (from[at + 128 + 32 * part + which]! >> (2 * quarter)) & 3;
        numbers[i] = (low + 16 * high - 32) * scale * ((from[at + 192 + (n >> 4)]! << 24) >> 24);
      }
      scales[block] = eights(numbers, to.subarray(block * BLOCK, (block + 1) * BLOCK));
    }
  }
}

/** To whole steps of a scale: 1 is the largest step down, 128 is zero, 255 the largest up. */
function eights(numbers: Float32Array, steps: Uint8Array): number {
  const scale = numbers.reduce((most, number) => Math.max(most, Math.abs(number)), 0) / 127;
  for (let i = 0; i < BLOCK; i++) steps[i] = scale ? Math.round(numbers[i]! / scale) + 128 : 128;
  return scale;
}

/** What stands for each piece of a word, as it is in the file. */
export class Table {
  #bytes: Uint8Array;
  #width: number;

  constructor(bytes: Uint8Array, { width }: Tensor) {
    this.#bytes = bytes;
    this.#width = width;
  }

  rows(pieces: readonly number[]): Float32Array {
    const found = new Float32Array(pieces.length * this.#width);
    const { block: many, bytes: size } = TYPES.fours;
    const blocks = this.#width / many;
    for (const [i, piece] of pieces.entries()) {
      for (let block = 0; block < blocks; block++) {
        const at = (piece * blocks + block) * size;
        const scale = half(this.#bytes, at);
        const to = i * this.#width + block * many;
        for (let k = 0; k < 16; k++) {
          const two = this.#bytes[at + 2 + k]!;
          found[to + k] = ((two & 15) - 8) * scale;
          found[to + 16 + k] = ((two >> 4) - 8) * scale;
        }
      }
    }
    return found;
  }
}

/** Reads a file in portions of any size. */
export class Portions {
  #parts: ReadableStreamDefaultReader<Bytes>;
  #part: Bytes = new Uint8Array();
  #at = 0;

  constructor(file: ReadableStream<Bytes>) {
    this.#parts = file.getReader();
  }

  /** Fills `into` with what comes next. */
  async read<T extends Uint8Array>(into: T): Promise<T> {
    for (let filled = 0; filled < into.length; ) {
      const part = await this.#next(into.length - filled);
      into.set(part, filled);
      filled += part.length;
    }
    return into;
  }

  async goTo(place: number): Promise<void> {
    while (this.#at < place) await this.#next(place - this.#at);
  }

  cancel = () => this.#parts.cancel();

  /** At most so many bytes. */
  async #next(most: number): Promise<Bytes> {
    while (!this.#part.length) {
      const { value } = await this.#parts.read();
      if (!value) throw new Error('the file of the model ends too early.');
      this.#part = value;
    }
    const part = this.#part.subarray(0, most);
    this.#part = this.#part.subarray(part.length);
    this.#at += part.length;
    return part;
  }
}
