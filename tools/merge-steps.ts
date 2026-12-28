// Makes src/speech/cohere-encoder-merged.onnx from the encoder of Cohere Transcribe 2 Nano.
//
// Browsers add some overhead to every step that a GPU does. The original plan has many tiny ones that a GPU
// can do in one go, but ONNX Runtime only merges these by itself for the CPU and for CUDA:
// - 145 normalisations, y = weight * x / sqrt(mean(x²) + epsilon), are 7 to 8 steps each;
// - 170 times a bias is added to a matrix product, which that step could do itself.
// It also computes word times, which the app does not need. The weights stay in their own file, untouched.
//
//   node tools/merge-steps.ts encoder_model_q4.onnx src/speech/cohere-encoder-merged.onnx

import { readFileSync, writeFileSync } from 'node:fs';

const [input, output] = process.argv.slice(2) as [string, string];
const file = readFileSync(input);

// ---- Protocol buffers, the format of .onnx files: just enough to read them and to write a few new nodes ----

interface Field {
  no: number;
  /** For numbers. */
  value: number;
  /** For everything else: where the contents are. */
  from: number;
  to: number;
  /** The whole field, with its tag. */
  raw: Buffer;
}

function varint(at: number): [value: number, next: number] {
  let value = 0;
  for (let shift = 1; ; shift *= 128) {
    const byte = file[at++]!;
    value += (byte & 127) * shift;
    if (byte < 128) return [value, at];
  }
}

function fields({ from, to }: { from: number; to: number }): Field[] {
  const found: Field[] = [];
  for (let at = from; at < to; ) {
    const start = at;
    let key: number, value = 0, contents: number;
    [key, at] = varint(at);
    const type = key % 8;
    if (type === 0) [value, contents] = varint(at);
    else if (type === 2) {
      let length: number;
      [length, at] = varint(at);
      contents = at + length;
    } else contents = at + (type === 5 ? 4 : 8);
    found.push({ no: Math.floor(key / 8), value, from: at, to: contents, raw: file.subarray(start, contents) });
    at = contents;
  }
  return found;
}

const text = ({ from, to }: Field) => file.toString('utf8', from, to);
const one = (parent: Field, no: number) => fields(parent).find((field) => field.no === no);

const number = (value: number): Buffer =>
  value < 128 ? Buffer.of(value) : Buffer.concat([Buffer.of((value % 128) + 128), number(Math.floor(value / 128))]);
const block = (no: number, contents: Buffer | string): Buffer => {
  const bytes = Buffer.from(contents as string);
  return Buffer.concat([number(no * 8 + 2), number(bytes.length), bytes]);
};
const integer = (no: number, value: number) => Buffer.concat([number(no * 8), number(value)]);

// ---- The graph. The numbers are from https://github.com/onnx/onnx/blob/main/onnx/onnx.proto ----

interface Node {
  raw: Buffer;
  inputs: string[];
  outputs: string[];
  name: string;
  op: string;
  attributes: Field[];
}

const model = fields({ from: 0, to: file.length });
const graph = model.find((field) => field.no === 7)!;
const parts = fields(graph);

const nodes = parts.filter((part) => part.no === 1).map((part): Node => {
  const all = fields(part);
  const texts = (no: number) => all.filter((field) => field.no === no).map(text);
  const attributes = all.filter((field) => field.no === 5);
  return { raw: part.raw, inputs: texts(1), outputs: texts(2), name: texts(3)[0]!, op: texts(4)[0]!, attributes };
});
const nameOf = (part: Field) => text(one(part, part.no === 5 ? 8 : 1)!);
const weights = new Set(parts.filter((part) => part.no === 5).map(nameOf));

const maker = new Map(nodes.flatMap((node) => node.outputs.map((name) => [name, node] as const)));
const users = new Map<string, Node[]>();
for (const node of nodes) for (const name of node.inputs) users.set(name, [...(users.get(name) ?? []), node]);

/** The step that uses this result, if there is only one and it is of this kind. */
function next(node: Node | undefined, op: string): Node | undefined {
  const using = node && users.get(node.outputs[0]!);
  return using?.length === 1 && using[0]!.op === op ? using[0] : undefined;
}

/** The first number of a constant. */
function constant(name: string): number | undefined {
  const node = maker.get(name);
  if (node?.op !== 'Constant') return undefined;
  const tensor = one(node.attributes[0]!, 5)!;
  const { from } = one(tensor, 9)!;
  return one(tensor, 2)!.value === 1 ? file.readFloatLE(from) : Number(file.readBigInt64LE(from));
}

const other = (node: Node, name: string) => node.inputs.find((input) => input !== name)!;

const epsilon = (value: number) => {
  const float = Buffer.alloc(5, 2 * 8 + 5);
  float.writeFloatLE(value, 1);
  return block(5, Buffer.concat([block(1, 'epsilon'), float, integer(20, 1)]));
};
// The axis is the last one, and stash_type 1 means computing with 32 bits. Both are the defaults.
const merge = (op: string, domain: string, inputs: string[], { name, outputs }: Node, attributes: Buffer[]) =>
  block(1, Buffer.concat([...inputs.map((i) => block(1, i)), block(2, outputs[0]!), block(3, name), block(4, op), ...attributes, block(7, domain)]));

/** New steps, by the last one of those that they replace. */
const merged = new Map<Node, { raw: Buffer; inputs: string[] }>();

for (const pow of nodes.filter((node) => node.op === 'Pow')) {
  const mean = next(pow, 'ReduceMean');
  const add = next(mean, 'Add');
  const root = next(add, 'Sqrt');
  const inverse = next(root, 'Div');
  const product = next(inverse, 'Mul');
  const scaled = next(next(product, 'Cast'), 'Mul');
  if (!scaled) continue;
  const [x] = pow.inputs as [string];
  const weight = scaled.inputs.find((name) => weights.has(name));
  const small = constant(other(add!, mean!.outputs[0]!));
  const asExpected = constant(pow.inputs[1]!) === 2 && constant(mean!.inputs[1]!) === -1 && constant(inverse!.inputs[0]!) === 1;
  if (!weight || !small || !asExpected || !product!.inputs.includes(x)) throw new Error(`${pow.name} is different`);
  const inputs = [x, weight];
  merged.set(scaled, { inputs, raw: merge('SimplifiedLayerNormalization', '', inputs, scaled, [epsilon(small)]) });
}
const norms = merged.size;

for (const product of nodes.filter((node) => node.op === 'MatMulNBits')) {
  const add = next(product, 'Add');
  const bias = add?.inputs.find((name) => weights.has(name));
  if (!bias) continue;
  const [a, matrix, scales, zero = ''] = product.inputs as [string, string, string, string?];
  const inputs = [a, matrix, scales, zero, '', bias];
  merged.set(add!, { inputs, raw: merge('MatMulNBits', 'com.microsoft', inputs, add!, product.attributes.map((field) => field.raw)) });
}

// Keep what the first output needs, in the same order.
const inputsOf = (node: Node) => merged.get(node)?.inputs ?? node.inputs;
const needed = new Set<Node>();
const [result] = parts.filter((part) => part.no === 12).map(nameOf);
for (const queue = [maker.get(result!)]; queue.length; ) {
  const node = queue.pop();
  if (!node || needed.has(node)) continue;
  needed.add(node);
  queue.push(...inputsOf(node).map((name) => maker.get(name)));
}
const used = new Set([...needed].flatMap(inputsOf));
const kept = parts.filter(({ no }, i) => {
  if (no === 1 || no === 13) return false; // the nodes, which follow below, and notes about the results between them
  if (no === 5) return used.has(nameOf(parts[i]!));
  return no !== 12 || nameOf(parts[i]!) === result;
});
const steps = nodes.filter((node) => needed.has(node)).map((node) => merged.get(node)?.raw ?? node.raw);
const contents = Buffer.concat([...steps, ...kept.map((part) => part.raw)]);
writeFileSync(output, Buffer.concat(model.map((field) => (field === graph ? block(7, contents) : field.raw))));
console.log(`${nodes.length} nodes became ${steps.length}: merged ${norms} normalisations and ${merged.size - norms} additions.`);
