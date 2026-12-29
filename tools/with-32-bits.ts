// The small version of Cohere's model computes with 16-bit numbers. Processors do not have them, and neither do all GPUs.
// This makes it compute with 32 bits. The weights stay as they are, in their own file: a step at the beginning converts
// them, once, when the model is loaded.

import { FLOAT, FLOAT16, INPUT, INT32, NOTE, RESULT, STEP, WEIGHT, block, change, constant, fields, integer, one, readStep, step, texts } from './onnx.ts';

/** `forCpu` because the runtime for browsers with a GPU can only look up words in 4 bits per number there. */
export function with32Bits(graph: Buffer, forCpu: boolean): Buffer {
  const parts = fields(graph);
  const converted = new Map<string, string>();
  const conversions: Buffer[] = [];

  const weights = parts.filter((part) => part.no === WEIGHT).map(({ body }) => {
    if (one(body, 2)!.value !== FLOAT16) return block(WEIGHT, moved(body));
    if (one(body, 14)?.value !== 1) return block(WEIGHT, widened(body)); // it is small, so it is in the graph itself
    const [name] = texts(body, 8) as [string];
    converted.set(name, `${name}/32`);
    conversions.push(step('Cast', [name], `${name}/32`, [['to', FLOAT]]));
    return block(WEIGHT, moved(body));
  });

  const steps = parts.filter((part) => part.no === STEP).map(({ raw, body }) => {
    const { op, inputs, outputs, attributes } = readStep(raw);
    const from = inputs.map((name) => converted.get(name) ?? name);
    if (op === 'GatherBlockQuantized' && forCpu) return lookUp(from, outputs[0]!, numberOf(attributes.map(({ body }) => body), 'block_size'));
    let i = 0;
    return block(STEP, change(body, (field) => {
      if (field.no === 1) return block(1, from[i++]!);
      if (field.no !== 5) return undefined;
      const isTarget = op === 'Cast' && texts(field.body, 1)[0] === 'to';
      return block(5, change(field.body, (each) =>
        each.no === 5 ? block(5, widened(each.body))
        : each.no === 3 && isTarget && each.value === FLOAT16 ? integer(3, FLOAT)
        : undefined,
      ));
    }));
  });

  const others = parts.filter(({ no }) => ![STEP, WEIGHT, NOTE].includes(no));
  const ends = others.map((part) => ([INPUT, RESULT].includes(part.no) ? block(part.no, retyped(part.body)) : part.raw));
  return Buffer.concat([...conversions, ...steps, ...weights, ...ends]);
}

/** The library looks for the weights under the name of the version with 32 bits. */
const moved = (tensor: Buffer) =>
  change(tensor, ({ no, body }) => {
    const [key, value] = no === 13 ? [texts(body, 1)[0], texts(body, 2)[0]!] : [];
    return key === 'location' ? block(13, Buffer.concat([block(1, key), block(2, value!.replace('_q4f16.', '_q4.'))])) : undefined;
  });

/** A tensor in the graph itself, with 32 bits. */
function widened(tensor: Buffer): Buffer {
  if (one(tensor, 2)?.value !== FLOAT16) return tensor;
  const raw = one(tensor, 9);
  if (!raw) throw new Error('This tensor is stored in another way.');
  const halves = Array.from({ length: raw.body.length / 2 }, (_, i) => fromHalf(raw.body.readUInt16LE(2 * i)));
  const data = Buffer.alloc(4 * halves.length);
  halves.forEach((value, i) => data.writeFloatLE(value, 4 * i));
  return change(tensor, ({ no }) => (no === 2 ? integer(2, FLOAT) : no === 9 ? block(9, data) : undefined));
}

function fromHalf(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return exponent ? sign * (1 + fraction / 1024) * 2 ** (exponent - 15) : sign * fraction * 2 ** -24;
}

/** The type of an input or a result: 2 is the type, 1 its tensor, and 1 again the kind of its numbers. */
const retyped = (value: Buffer) =>
  change(value, (type) =>
    type.no !== 2 ? undefined
    : block(2, change(type.body, (tensor) =>
        tensor.no !== 1 ? undefined
        : block(1, change(tensor.body, ({ no, value }) => (no === 1 && value === FLOAT16 ? integer(1, FLOAT) : undefined))),
      )),
  );

const numberOf = (attributes: Buffer[], name: string) => one(attributes.find((each) => texts(each, 1)[0] === name)!, 3)!.value;

/** Rows of a table with 4 bits per number, two of them in each byte with the first one in the lower half. */
function lookUp([table, rows, scales]: string[], output: string, blockSize: number): Buffer {
  const at = (name: string) => `${output}/${name}`;
  return Buffer.concat([
    constant(at('16'), 16, INT32),
    constant(at('8'), 8, FLOAT),
    constant(at('last'), [-1]),
    constant(at('shape'), [0, 0, 0, blockSize]),
    step('Gather', [table!, rows!], at('bytes'), [['axis', 0]]),
    step('Cast', [at('bytes')], at('numbers'), [['to', INT32]]),
    step('Mod', [at('numbers'), at('16')], at('low')),
    step('Div', [at('numbers'), at('16')], at('high')),
    step('Unsqueeze', [at('low'), at('last')], at('low1')),
    step('Unsqueeze', [at('high'), at('last')], at('high1')),
    step('Concat', [at('low1'), at('high1')], at('pairs'), [['axis', 4]]),
    step('Reshape', [at('pairs'), at('shape')], at('steps')),
    step('Cast', [at('steps')], at('floats'), [['to', FLOAT]]),
    step('Sub', [at('floats'), at('8')], at('centred')),
    step('Gather', [scales!, rows!], at('scales'), [['axis', 0]]),
    step('Mul', [at('centred'), at('scales')], output),
  ]);
}
