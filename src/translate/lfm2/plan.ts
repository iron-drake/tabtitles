// Changes the plan of LFM2, which says how to compute, so that the model takes about half the memory. Its largest part is a
// table with 1,024 numbers for each of 65,536 parts of words. The original has it with 16 bits per number, and when it
// runs, a second time the other way round, to choose the next word. Here it is there once, with 8 bits, for both.
//
// The new plan computes with 32 bits, because not every GPU knows 16. And instead of saying how likely every part of a
// word is to come next, for all positions, it only says which one it is.

import {
  BYTE, FLOAT, FLOAT16, GRAPH, INPUT, INT64, NOTE, RESULT, STEP, WEIGHT,
  all, block, constant, fields, integer, join, one, readStep, retyped, step, texts, widened, type Field,
} from '../../onnx.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/** Where the numbers that the model has learned come from, and where the new plan looks for them. */
export interface Layout {
  /** So large is the new file. */
  bytes: number;
  /** In the order of the original file. */
  parts: Part[];
}
export interface Part {
  from: number;
  bytes: number;
  to: number;
  /** As it is, with 32 instead of 16 bits, or as the table, which also has a scale for every 32 numbers. */
  becomes: 'same' | 'wider' | { scales: number };
}

/** Under this name, the plan looks for the file. */
export const FILE = 'weights';
/** So many numbers of the table share a scale. */
export const BLOCK = 32;
const BITS = 8;
/** The original is ready for 128,000 parts of words in a row. Nobody says a sentence with more than this. */
export const MOST_POSITIONS = 1024;

const TABLE = 'model.embed_tokens.weight';

/** With the names of all results. The first one is the number of the next part of a word. */
export function smallerPlan(original: Bytes): { plan: Bytes; layout: Layout; results: string[] } {
  const model = fields(original);
  const graph = model.find(({ no }) => no === GRAPH)!;
  const parts = fields(graph.body);
  const steps = parts.filter(({ no }) => no === STEP).map(({ raw }) => readStep(raw));

  const layout: Layout = { bytes: 0, parts: [] };
  const place = (bytes: number) => {
    const at = layout.bytes;
    layout.bytes += Math.ceil(bytes / 16) * 16;
    return at;
  };
  let words = 0;
  let width = 0;
  const weights = parts.filter(({ no }) => no === WEIGHT).flatMap(({ body }) => {
    if (one(body, 14)?.value !== 1) return block(WEIGHT, widened(body)); // it is small, so it is in the plan itself
    const [name] = texts(body, 8) as [string];
    const isHalf = one(body, 2)!.value === FLOAT16;
    let sizes = all(body, 1).map(({ value }) => value);
    const where = new Map(all(body, 13).map((note) => [texts(note.body, 1)[0]!, Number(texts(note.body, 2)[0])]));
    const from = where.get('offset') ?? 0;
    let bytes = where.get('length')!;
    if (name === TABLE) {
      [words, width] = sizes as [number, number];
      const blocks = width / BLOCK;
      const [table, scales] = [place(words * width), place(4 * words * blocks)];
      layout.parts.push({ from, bytes, to: table, becomes: { scales } });
      return [
        weight('words', BYTE, [words, blocks, BLOCK], table, words * width),
        weight('words/scales', FLOAT, [words, blocks], scales, 4 * words * blocks),
        weight('words/scales3', FLOAT, [words, blocks, 1], scales, 4 * words * blocks),
      ];
    }
    if (name === 'cos_cache' || name === 'sin_cache') {
      bytes *= MOST_POSITIONS / sizes[0]!;
      sizes = [MOST_POSITIONS, ...sizes.slice(1)];
    }
    const length = isHalf ? 2 * bytes : bytes;
    const to = place(length);
    layout.parts.push({ from, bytes, to, becomes: isHalf ? 'wider' : 'same' });
    return weight(name, isHalf ? FLOAT : one(body, 2)!.value, sizes, to, length);
  });
  layout.parts.sort((a, b) => a.from - b.from);

  const changed = steps.flatMap(({ raw, op, inputs, outputs }) => {
    const [result] = outputs as [string];
    if (op === 'Transpose' && inputs[0] === TABLE) return [];
    if (op === 'Gather' && inputs[0] === TABLE) {
      const settings: [string, number][] = [['bits', BITS], ['block_size', BLOCK], ['gather_axis', 0], ['quantize_axis', 2]];
      return [
        step('GatherBlockQuantized', ['words', inputs[1]!, 'words/scales3'], `${result}/blocks`, settings, undefined, 'com.microsoft'),
        constant(`${result}/sizes`, [0, 0, width]),
        step('Reshape', [`${result}/blocks`, `${result}/sizes`], result),
      ];
    }
    if (op === 'MatMul') {
      const settings: [string, number][] = [['K', width], ['N', words], ['bits', BITS], ['block_size', BLOCK]];
      return [
        ...['from', 'to', 'axis'].map((name, i) => constant(`last/${name}`, [[-1, 2 ** 31, 1][i]!])),
        step('Slice', [inputs[0]!, 'last/from', 'last/to', 'last/axis'], 'last'),
        step('MatMulNBits', ['last', 'words', 'words/scales'], 'likely', settings, undefined, 'com.microsoft'),
        step('ArgMax', ['likely'], 'next', [['axis', 2], ['keepdims', 0]]),
      ];
    }
    return outputs.includes('logits') ? [] : [raw];
  });

  const others = parts.filter(({ no }) => ![STEP, WEIGHT, NOTE].includes(no)).map((part) => {
    if (part.no !== INPUT && part.no !== RESULT) return part.raw;
    return block(part.no, nameOf(part) === 'logits' ? resultOf('next', INT64) : retyped(part.body));
  });
  const contents = join([...changed, ...weights, ...others]);
  const plan = join(model.map((field) => (field === graph ? block(GRAPH, contents) : field.raw)));
  return { plan, layout, results: fields(contents).filter(({ no }) => no === RESULT).map(nameOf) };
}

const nameOf = ({ body }: Field) => texts(body, 1)[0]!;

/** A tensor in the other file. */
const weight = (name: string, type: number, sizes: number[], from: number, bytes: number) => {
  const where = [['location', FILE], ['offset', `${from}`], ['length', `${bytes}`]] as const;
  return block(WEIGHT, join([
    ...sizes.map((size) => integer(1, size)),
    integer(2, type),
    block(8, name),
    ...where.map(([key, value]) => block(13, join([block(1, key), block(2, value)]))),
    integer(14, 1),
  ]));
};

/** One number for each text. */
const resultOf = (name: string, type: number) => {
  const sizes = block(2, join([1, 1].map((size) => block(1, integer(1, size)))));
  return join([block(1, name), block(2, block(1, join([integer(1, type), sizes])))]);
};
