// Protocol buffers, the format of .onnx files: just enough to read them and to write a few new steps. For the browser,
// and for the tools.
// The numbers of the fields are from https://github.com/onnx/onnx/blob/main/onnx/onnx.proto

type Bytes = Uint8Array<ArrayBuffer>;

export interface Field {
  no: number;
  /** For numbers. */
  value: number;
  /** For everything else: the contents. */
  body: Bytes;
  /** The whole field, with its tag. */
  raw: Bytes;
}

function varint(message: Bytes, at: number): [value: number, next: number] {
  let value = 0;
  for (let shift = 1; ; shift *= 128) {
    const byte = message[at++]!;
    value += (byte & 127) * shift;
    if (byte < 128) return [value, at];
  }
}

export function fields(message: Bytes): Field[] {
  const found: Field[] = [];
  for (let at = 0; at < message.length; ) {
    const start = at;
    let key: number, value = 0, end: number;
    [key, at] = varint(message, at);
    const type = key % 8;
    if (type === 0) [value, end] = varint(message, at);
    else if (type === 2) {
      let length: number;
      [length, at] = varint(message, at);
      end = at + length;
    } else end = at + (type === 5 ? 4 : 8);
    found.push({ no: Math.floor(key / 8), value, body: message.subarray(at, end), raw: message.subarray(start, end) });
    at = end;
  }
  return found;
}

const asText = new TextDecoder();
const asBytes = new TextEncoder();

export const one = (message: Bytes, no: number) => fields(message).find((field) => field.no === no);
export const all = (message: Bytes, no: number) => fields(message).filter((field) => field.no === no);
export const texts = (message: Bytes, no: number) => all(message, no).map(({ body }) => asText.decode(body));

export function join(parts: Bytes[]): Bytes {
  const whole = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

/** Numbers as they are stored: the lowest byte first. */
export const numbersIn = ({ buffer, byteOffset, byteLength }: Bytes) => new DataView(buffer, byteOffset, byteLength);
export function bytesOf(length: number, write: (view: DataView) => void): Bytes {
  const bytes = new Uint8Array(length);
  write(numbersIn(bytes));
  return bytes;
}

const number = (value: number): Bytes =>
  value < 128 ? Uint8Array.of(value) : join([Uint8Array.of((value % 128) + 128), number(Math.floor(value / 128))]);
export const integer = (no: number, value: number) => join([number(no * 8), number(value)]);
export const block = (no: number, contents: Bytes | string): Bytes => {
  const bytes = typeof contents === 'string' ? asBytes.encode(contents) : contents;
  return join([number(no * 8 + 2), number(bytes.length), bytes]);
};
/** The same message with some of its fields changed, or left out. */
export const change = (message: Bytes, how: (field: Field) => Bytes | undefined) =>
  join(fields(message).map((field) => how(field) ?? field.raw));

// ---- What the messages of a graph consist of ----

export const GRAPH = 7;
export const STEP = 1;
export const WEIGHT = 5;
export const INPUT = 11;
export const RESULT = 12;
/** Notes about the values between the steps. */
export const NOTE = 13;

/** The kinds of numbers in a tensor. */
export const FLOAT = 1;
export const BYTE = 2;
export const INT32 = 6;
export const INT64 = 7;
export const FLOAT16 = 10;

export interface Step {
  raw: Bytes;
  inputs: string[];
  outputs: string[];
  name: string;
  op: string;
  attributes: Field[];
}

export function readStep(raw: Bytes): Step {
  const { body } = fields(raw)[0]!;
  const [name = ''] = texts(body, 3);
  return { raw, inputs: texts(body, 1), outputs: texts(body, 2), name, op: texts(body, 4)[0]!, attributes: all(body, 5) };
}

/** A new step. Its attributes are either complete, or numbers with a name. */
export function step(
  op: string,
  inputs: string[],
  output: string | string[],
  attributes: (Bytes | [string, number])[] = [],
  name = `${[output].flat()[0]}/${op}`,
  domain?: string,
): Bytes {
  const written = attributes.map((each) =>
    Array.isArray(each) ? block(5, join([block(1, each[0]), integer(3, each[1]), integer(20, 2)])) : each,
  );
  const names = [...inputs.map((each) => block(1, each)), ...[output].flat().map((each) => block(2, each)), block(3, name), block(4, op)];
  return block(STEP, join([...names, ...written, ...(domain === undefined ? [] : [block(7, domain)])]));
}

/** For an attribute that is not a whole number. */
export function fraction(name: string, value: number): Bytes {
  const bytes = bytesOf(4, (view) => view.setFloat32(0, value, true));
  return block(5, join([block(1, name), join([number(2 * 8 + 5), bytes]), integer(20, 1)]));
}

/** An input or a result of the whole plan. Sizes that can be any have a name. */
export function value(name: string, type: number, sizes: (number | string)[]): Bytes {
  const shape = sizes.map((size) => block(1, typeof size === 'number' ? integer(1, size) : block(2, size)));
  return join([block(1, name), block(2, block(1, join([integer(1, type), block(2, join(shape))])))]);
}

/** A tensor in another file. */
export function outside(name: string, type: number, sizes: number[], file: string, from: number, bytes: number): Bytes {
  const where = [['location', file], ['offset', `${from}`], ['length', `${bytes}`]] as const;
  return block(WEIGHT, join([
    ...sizes.map((size) => integer(1, size)),
    integer(2, type),
    block(8, name),
    ...where.map(([key, text]) => block(13, join([block(1, key), block(2, text)]))),
    integer(14, 1),
  ]));
}

/** A step that always gives these numbers: a list, a single one, or a table of these `sizes`. */
export function constant(output: string, values: number | number[], type = INT64, sizes?: number[]): Bytes {
  const list = [values].flat();
  const size = type === INT64 ? 8 : 4;
  const data = bytesOf(list.length * size, (view) =>
    list.forEach((value, i) => {
      if (type === INT64) view.setBigInt64(i * size, BigInt(value), true);
      else if (type === INT32) view.setInt32(i * size, value, true);
      else view.setFloat32(i * size, value, true);
    }),
  );
  const dimensions = (sizes ?? (Array.isArray(values) ? [list.length] : [])).map((size) => integer(1, size));
  const tensor = join([...dimensions, integer(2, type), block(9, data)]);
  const attribute = join([block(1, 'value'), block(5, tensor), integer(20, 4)]);
  return step('Constant', [], output, [block(5, attribute)]);
}

// ---- From 16 to 32 bits ----

export function fromHalf(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return exponent ? sign * (1 + fraction / 1024) * 2 ** (exponent - 15) : sign * fraction * 2 ** -24;
}

/** A tensor in the graph itself, with 32 bits. */
export function widened(tensor: Bytes): Bytes {
  if (one(tensor, 2)?.value !== FLOAT16) return tensor;
  const raw = one(tensor, 9);
  if (!raw) throw new Error('This tensor is stored in another way.');
  const halves = numbersIn(raw.body);
  const data = bytesOf(2 * halves.byteLength, (view) => {
    for (let at = 0; at < halves.byteLength; at += 2) view.setFloat32(2 * at, fromHalf(halves.getUint16(at, true)), true);
  });
  return change(tensor, ({ no }) => (no === 2 ? integer(2, FLOAT) : no === 9 ? block(9, data) : undefined));
}

/** The type of an input or a result: 2 is the type, 1 its tensor, and 1 again the kind of its numbers. */
export const retyped = (value: Bytes) =>
  change(value, (type) =>
    type.no !== 2 ? undefined
    : block(2, change(type.body, (tensor) =>
        tensor.no !== 1 ? undefined
        : block(1, change(tensor.body, ({ no, value }) => (no === 1 && value === FLOAT16 ? integer(1, FLOAT) : undefined))),
      )),
  );
