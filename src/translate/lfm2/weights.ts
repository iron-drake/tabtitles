// Puts the numbers that LFM2 has learned where its smaller plan looks for them, while they are read from the original
// file. That way, the large table never has to be in memory as it was.

import { fromHalf } from '../../onnx.ts';
import { BLOCK, type Layout } from './plan.ts';

type Bytes = Uint8Array<ArrayBuffer>;

const PORTION = 2 ** 16;
/** All numbers that 16 bits can express. */
const WIDE = Float32Array.from({ length: 2 ** 16 }, (_, bits) => fromHalf(bits));

export async function arrange(original: ReadableStream<Bytes>, { bytes, parts }: Layout): Promise<Bytes> {
  const file = new Uint8Array(bytes);
  const reader = new Portions(original.getReader());
  const portion = new Uint8Array(PORTION);
  let at = 0;
  for (const { from, bytes, to, becomes } of parts) {
    await reader.skip(from - at);
    at = from + bytes;
    if (becomes === 'same') {
      await reader.read(file.subarray(to, to + bytes));
      continue;
    }
    for (let done = 0; done < bytes; done += PORTION) {
      const some = portion.subarray(0, Math.min(PORTION, bytes - done));
      await reader.read(some);
      const halves = new Uint16Array(some.buffer, 0, some.length / 2);
      if (becomes === 'wider') {
        const wide = new Float32Array(file.buffer, to + 2 * done, halves.length);
        for (let i = 0; i < halves.length; i++) wide[i] = WIDE[halves[i]!]!;
      } else {
        const first = done / 2; // number of the table
        const scales = new Float32Array(file.buffer, becomes.scales + (4 * first) / BLOCK, halves.length / BLOCK);
        shrink(halves, file.subarray(to + first, to + first + halves.length), scales);
      }
    }
  }
  await reader.cancel();
  return file;
}

/** To whole steps of a scale that each block has for itself: 1 is the largest step down, 128 is zero, 255 the largest up. */
export function shrink(halves: Uint16Array, steps: Uint8Array, scales: Float32Array): void {
  for (let block = 0; block < scales.length; block++) {
    const start = block * BLOCK;
    let most = 0;
    for (let i = start; i < start + BLOCK; i++) most = Math.max(most, Math.abs(WIDE[halves[i]!]!));
    const scale = most / 127;
    scales[block] = scale;
    for (let i = start; i < start + BLOCK; i++) steps[i] = scale ? Math.round(WIDE[halves[i]!]! / scale) + 128 : 128;
  }
}

/** Reads a file in portions of any size. */
class Portions {
  #parts: ReadableStreamDefaultReader<Bytes>;
  #part: Bytes = new Uint8Array();

  constructor(parts: ReadableStreamDefaultReader<Bytes>) {
    this.#parts = parts;
  }

  /** Fills `into` with what comes next. */
  async read(into: Uint8Array): Promise<void> {
    for (let filled = 0; filled < into.length; ) {
      const part = await this.#next(into.length - filled);
      into.set(part, filled);
      filled += part.length;
    }
  }

  async skip(bytes: number): Promise<void> {
    while (bytes > 0) bytes -= (await this.#next(bytes)).length;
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
    return part;
  }
}
