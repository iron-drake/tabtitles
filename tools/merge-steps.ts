// Makes the files in src/speech/cohere from those of Cohere Transcribe 2 Nano on Hugging Face. They say how to compute;
// the weights stay in their own files, untouched, and come from there.
//
// Browsers add some overhead to every step that a GPU does. The original plans have many tiny ones that a GPU
// can do in one go, but ONNX Runtime only merges these by itself for the CPU and for CUDA:
// - normalisations, y = weight * x / sqrt(mean(x²) + epsilon), are 7 to 8 steps each;
// - a bias that is added to a matrix product, which that step could do itself.
// The decoder also sends one number to the GPU only to convert it there, and then waits for it, for every word.
// The encoder also computes word times, which the app does not need.
// The decoder only gives its opinion on the next word, and the app sometimes needs it for a whole text.
//
//   node tools/merge-steps.ts encoder_model_q4f16.onnx src/speech/cohere/small-encoder.onnx
//   node tools/merge-steps.ts decoder_model_merged_q4f16.onnx src/speech/cohere/small-decoder-gpu.onnx
//   node tools/merge-steps.ts decoder_model_merged_q4f16.onnx src/speech/cohere/small-decoder-cpu.onnx cpu
//   node tools/merge-steps.ts encoder_model_q4.onnx src/speech/cohere/large-encoder-gpu.onnx
//   node tools/merge-steps.ts decoder_model_merged_q4.onnx src/speech/cohere/large-decoder-gpu.onnx

import { readFileSync, writeFileSync } from 'node:fs';
import {
  FLOAT, GRAPH, NOTE, RESULT, STEP, WEIGHT,
  block, bytesOf, constant, fields, integer, join, numbersIn, one, readStep, step, texts, type Field, type Step,
} from '../src/onnx.ts';
import { with32Bits } from './with-32-bits.ts';

const [input, output, processor] = process.argv.slice(2) as [string, string, string?];
const model = fields(Uint8Array.from(readFileSync(input)));
const graph = model.find((field) => field.no === GRAPH)!;
const parts = fields(input.includes('f16') ? with32Bits(graph.body, processor === 'cpu') : graph.body);
const steps = parts.filter((part) => part.no === STEP).map((part) => readStep(part.raw));
const nameOf = (part: Field) => texts(part.body, part.no === WEIGHT ? 8 : 1)[0]!;

const maker = new Map(steps.flatMap((each) => each.outputs.map((name) => [name, each] as const)));
const users = new Map<string, Step[]>();
for (const each of steps) for (const name of each.inputs) users.set(name, [...(users.get(name) ?? []), each]);

const weights = new Set(parts.filter((part) => part.no === WEIGHT).map(nameOf));
for (const each of steps) {
  if (each.op === 'Cast' && weights.has(each.inputs[0]!)) weights.add(each.outputs[0]!); // to 32 bits
  if (each.op === 'Constant' && isList(each)) weights.add(each.outputs[0]!); // a few are in the graph itself
}

function isList({ attributes }: Step): boolean {
  const tensor = one(attributes[0]!.body, 5)?.body;
  return !!tensor && one(tensor, 2)!.value === FLOAT && fields(tensor).filter((field) => field.no === 1).length === 1;
}

/** The step that uses this result, if there is only one and it is of this kind. */
function next(before: Step | undefined, op: string): Step | undefined {
  const using = before && users.get(before.outputs[0]!);
  return using?.length === 1 && using[0]!.op === op ? using[0] : undefined;
}

/** The first number of a constant. */
function valueOf(name: string): number | undefined {
  const made = maker.get(name);
  if (made?.op !== 'Constant') return undefined;
  const tensor = one(made.attributes[0]!.body, 5)!.body;
  const { body } = one(tensor, 9)!;
  const numbers = numbersIn(body);
  return one(tensor, 2)!.value === FLOAT ? numbers.getFloat32(0, true) : Number(numbers.getBigInt64(0, true));
}

const other = ({ inputs }: Step, name: string) => inputs.find((input) => input !== name)!;

const epsilon = (value: number) => {
  const float = bytesOf(5, (view) => {
    view.setUint8(0, 2 * 8 + 5);
    view.setFloat32(1, value, true);
  });
  return block(5, join([block(1, 'epsilon'), float, integer(20, 1)]));
};

/** New steps, by the last one of those that they replace. */
const merged = new Map<Step, { raw: Uint8Array<ArrayBuffer>; inputs: string[] }>();
/** The axis is the last one, and stash_type 1 means computing with 32 bits. Both are the defaults. */
function merge(op: string, domain: string, inputs: string[], last: Step, attributes: Uint8Array<ArrayBuffer>[]): void {
  merged.set(last, { inputs, raw: step(op, inputs, last.outputs[0]!, attributes, last.name, domain) });
}

for (const pow of steps.filter(({ op }) => op === 'Pow')) {
  const mean = next(pow, 'ReduceMean');
  const add = next(mean, 'Add');
  const root = next(add, 'Sqrt');
  const inverse = next(root, 'Div');
  const product = next(inverse, 'Mul');
  const scaled = next(next(product, 'Cast'), 'Mul');
  if (!scaled) continue;
  const [x] = pow.inputs as [string];
  const weight = scaled.inputs.find((name) => weights.has(name));
  const small = valueOf(other(add!, mean!.outputs[0]!));
  const asExpected = valueOf(pow.inputs[1]!) === 2 && valueOf(mean!.inputs[1]!) === -1 && valueOf(inverse!.inputs[0]!) === 1;
  if (!weight || !small || !asExpected || !product!.inputs.includes(x)) throw new Error(`${pow.name} is different`);
  merge('SimplifiedLayerNormalization', '', [x, weight], scaled, [epsilon(small)]);
}
const norms = merged.size;

for (const product of steps.filter(({ op }) => op === 'MatMulNBits')) {
  const add = next(product, 'Add');
  const bias = add?.inputs.find((name) => weights.has(name));
  if (!bias) continue;
  const [a, matrix, scales, zero = ''] = product.inputs as [string, string, string, string?];
  merge('MatMulNBits', 'com.microsoft', [a, matrix, scales, zero, '', bias], add!, product.attributes.map(({ raw }) => raw));
}

const products = merged.size - norms;

// a * (b == c) needs the result of the comparison as a number. Choosing between a and 0 does not, so it stays on the CPU.
for (const comparison of steps.filter(({ op }) => op === 'Equal')) {
  const cast = next(comparison, 'Cast');
  const product = next(cast, 'Mul');
  if (!product) continue;
  const [result, zero] = [product.outputs[0]!, `${product.outputs[0]}/0`];
  const inputs = [comparison.outputs[0]!, other(product, cast!.outputs[0]!)];
  merged.set(product, { inputs, raw: join([constant(zero, 0), step('Where', [...inputs, zero], result)]) });
}

// The decoder leaves out everything but the last position before it says which word comes next. The app also asks it about
// whole texts (src/speech/second-look.ts), so it has to keep all of them.
let last = maker.get('logits');
while (last && last.op !== 'Slice') last = maker.get(last.inputs.find((name) => maker.has(name) && !weights.has(name))!);
if (last) merged.set(last, { inputs: [last.inputs[0]!], raw: step('Identity', [last.inputs[0]!], last.outputs[0]!) });

// Keep what the results need, in the same order.
const inputsOf = (each: Step) => merged.get(each)?.inputs ?? each.inputs;
const isWanted = (result: string) => !result.startsWith('word_');
const needed = new Set<Step>();
for (const queue = parts.filter((part) => part.no === RESULT).map(nameOf).filter(isWanted).map((name) => maker.get(name)); queue.length; ) {
  const each = queue.pop();
  if (!each || needed.has(each)) continue;
  needed.add(each);
  queue.push(...inputsOf(each).map((name) => maker.get(name)));
}
const used = new Set([...needed].flatMap(inputsOf));
const kept = parts.filter((part) => {
  if (part.no === STEP || part.no === NOTE) return false; // the steps follow below
  if (part.no === WEIGHT) return used.has(nameOf(part));
  return part.no !== RESULT || isWanted(nameOf(part));
});
const plan = steps.filter((each) => needed.has(each)).map((each) => merged.get(each)?.raw ?? each.raw);
const contents = join([...plan, ...kept.map((part) => part.raw)]);
writeFileSync(output, join(model.map((field) => (field === graph ? block(GRAPH, contents) : field.raw))));
const conversions = merged.size - norms - products - (last ? 1 : 0);
console.log(`${steps.length} steps became ${plan.length}: merged ${norms} normalisations and ${products} additions, avoided ${conversions} conversions.`);
