// Reads the beginning of a GGUF file, in which llama.cpp keeps a model: facts about it, its words, and where its numbers are.
// The format: https://github.com/ggml-org/ggml/blob/master/docs/gguf.md

type Bytes = Uint8Array<ArrayBuffer>;
type Fact = number | boolean | string | Fact[];

export interface Tensor {
  name: string;
  /** How its numbers are written. */
  type: number;
  /** How many in a row, and how many rows. */
  width: number;
  rows: number;
  /** Where they begin in the file. */
  from: number;
  bytes: number;
}
export interface Head {
  facts: Map<string, Fact>;
  /** In the order of the file. */
  tensors: Tensor[];
  /** Where the numbers begin. */
  start: number;
}

/** So many numbers are always written together, in so many bytes. */
export const TYPES = {
  /** 32 bits each. */
  whole: { id: 0, block: 1, bytes: 4 },
  /** 4 bits each, and a scale. */
  fours: { id: 2, block: 32, bytes: 18 },
  /** 4 bits each, a scale and the smallest of them. */
  foursAbove: { id: 3, block: 32, bytes: 20 },
  /** 6 bits each, and scales for every 16. */
  sixes: { id: 14, block: 256, bytes: 210 },
} as const;
const typeOf = (id: number) => Object.values(TYPES).find((type) => type.id === id);

const ALIGNED = 32;

/** `bytes` are as much of the file as it takes, or more. */
export function readHead(bytes: Bytes): Head {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = new TextDecoder();
  let at = 0;
  const skip = (size: number) => (at += size) - size;
  const int = () => view.getUint32(skip(4), true);
  const long = () => Number(view.getBigUint64(skip(8), true));
  const string = () => {
    const length = long();
    return text.decode(bytes.subarray(skip(length), at));
  };
  // By their number in the format.
  const readers: (() => Fact)[] = [
    () => view.getUint8(skip(1)),
    () => view.getInt8(skip(1)),
    () => view.getUint16(skip(2), true),
    () => view.getInt16(skip(2), true),
    int,
    () => view.getInt32(skip(4), true),
    () => view.getFloat32(skip(4), true),
    () => view.getUint8(skip(1)) === 1,
    string,
    () => {
      const read = readers[int()]!;
      return Array.from({ length: long() }, () => read());
    },
    long,
    () => Number(view.getBigInt64(skip(8), true)),
    () => view.getFloat64(skip(8), true),
  ];

  if (text.decode(bytes.subarray(0, skip(4) + 4)) !== 'GGUF') throw new Error('this is not a GGUF file.');
  int(); // the version of the format
  const count = long();
  const facts = new Map(Array.from({ length: long() }, () => [string(), readers[int()]!()] as const));
  const tensors = Array.from({ length: count }, () => {
    const name = string();
    const [width = 1, rows = 1] = Array.from({ length: int() }, long);
    const type = int();
    const how = typeOf(type);
    if (!how) throw new Error(`the numbers of ${name} are written in an unknown way.`);
    return { name, type, width, rows, from: long(), bytes: (width * rows * how.bytes) / how.block };
  });
  const start = Math.ceil(at / ALIGNED) * ALIGNED;
  for (const tensor of tensors) tensor.from += start;
  return { facts, tensors: tensors.toSorted((a, b) => a.from - b.from), start };
}
