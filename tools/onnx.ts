// Protocol buffers, the format of .onnx files: just enough to read them and to write a few new steps.
// The numbers of the fields are from https://github.com/onnx/onnx/blob/main/onnx/onnx.proto

export interface Field {
  no: number;
  /** For numbers. */
  value: number;
  /** For everything else: the contents. */
  body: Buffer;
  /** The whole field, with its tag. */
  raw: Buffer;
}

function varint(message: Buffer, at: number): [value: number, next: number] {
  let value = 0;
  for (let shift = 1; ; shift *= 128) {
    const byte = message[at++]!;
    value += (byte & 127) * shift;
    if (byte < 128) return [value, at];
  }
}

export function fields(message: Buffer): Field[] {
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

export const one = (message: Buffer, no: number) => fields(message).find((field) => field.no === no);
export const texts = (message: Buffer, no: number) =>
  fields(message).filter((field) => field.no === no).map((field) => field.body.toString());

export const number = (value: number): Buffer =>
  value < 128 ? Buffer.of(value) : Buffer.concat([Buffer.of((value % 128) + 128), number(Math.floor(value / 128))]);
export const integer = (no: number, value: number) => Buffer.concat([number(no * 8), number(value)]);
export const block = (no: number, contents: Buffer | string): Buffer => {
  const bytes = Buffer.from(contents as string);
  return Buffer.concat([number(no * 8 + 2), number(bytes.length), bytes]);
};
/** The same message with some of its fields changed, or left out. */
export const change = (message: Buffer, how: (field: Field) => Buffer | undefined) =>
  Buffer.concat(fields(message).map((field) => how(field) ?? field.raw));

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
export const INT32 = 6;
export const INT64 = 7;
export const FLOAT16 = 10;

export interface Step {
  raw: Buffer;
  inputs: string[];
  outputs: string[];
  name: string;
  op: string;
  attributes: Field[];
}

export function readStep(raw: Buffer): Step {
  const { body } = fields(raw)[0]!;
  const [name = ''] = texts(body, 3);
  const attributes = fields(body).filter((field) => field.no === 5);
  return { raw, inputs: texts(body, 1), outputs: texts(body, 2), name, op: texts(body, 4)[0]!, attributes };
}

/** A new step. Its attributes are either complete, or numbers with a name. */
export function step(op: string, inputs: string[], output: string, attributes: (Buffer | [string, number])[] = [], name = `${output}/${op}`, domain?: string): Buffer {
  const written = attributes.map((each) =>
    Buffer.isBuffer(each) ? each : block(5, Buffer.concat([block(1, each[0]), integer(3, each[1]), integer(20, 2)])),
  );
  return block(STEP, Buffer.concat([...inputs.map((i) => block(1, i)), block(2, output), block(3, name), block(4, op), ...written, ...(domain === undefined ? [] : [block(7, domain)])]));
}

/** A step that always gives these numbers: a list, or a single one. */
export function constant(output: string, values: number | number[], type = INT64): Buffer {
  const list = [values].flat();
  const data = Buffer.alloc(list.length * (type === INT64 ? 8 : 4));
  list.forEach((value, i) => {
    if (type === INT64) data.writeBigInt64LE(BigInt(value), 8 * i);
    else if (type === INT32) data.writeInt32LE(value, 4 * i);
    else data.writeFloatLE(value, 4 * i);
  });
  const sizes = Array.isArray(values) ? [integer(1, list.length)] : [];
  const tensor = Buffer.concat([...sizes, integer(2, type), block(9, data)]);
  const attribute = Buffer.concat([block(1, 'value'), block(5, tensor), integer(20, 4)]);
  return step('Constant', [], output, [block(5, attribute)]);
}
