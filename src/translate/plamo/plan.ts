// The plan of PLaMo 3 Translate for ONNX Runtime, which says how to compute. The file of the model only has its numbers, for
// llama.cpp. The steps are those of `modeling_plamo.py`, which belongs to the model: 16 layers, and each of them first looks
// back at the words before and then thinks about them.
//
// It computes with 32 bits, because not every GPU knows 16. And instead of saying how likely every piece of a word is to come
// next, it only says which one it is.

import { BYTE, FLOAT, GRAPH, INPUT, INT32, INT64, RESULT, block, constant, fraction, integer, join, outside, step, value } from '../../onnx.ts';
import { TYPES, type Head, type Tensor } from './gguf.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/** Where the numbers that the model has learned come from, and where the plan looks for them. */
export interface Layout {
  /** So large is the new file. */
  bytes: number;
  /** In the order of the original file. */
  parts: Part[];
  /** What stands for each piece of a word. The plan does not have it, because looking it up takes no GPU. */
  table: Tensor;
}
export interface Part {
  tensor: Tensor;
  /** With so many bits for each number, and a scale for every `BLOCK` of them. Without, they stay as they are. */
  bits?: 4 | 8;
  to: number;
  scales: number;
}

/** What the plan does not say, but everyone who uses it has to know. */
export interface Shape {
  layers: number;
  /** So many numbers stand for a piece of a word. */
  width: number;
  /** So many of them does each layer remember, twice. */
  remembered: number;
}

/** Under this name, the plan looks for the numbers. */
export const FILE = 'weights';
/** So many numbers share a scale. */
export const BLOCK = 32;
/** The model is ready for 262,144 pieces of words in a row. A sentence and those before it have far less than this. */
export const MOST_POSITIONS = 2048;

const MICROSOFT = 'com.microsoft';

export function planOf({ facts, tensors }: Head): { plan: Bytes; layout: Layout; shape: Shape; results: string[] } {
  const fact = (name: string) => facts.get(`plamo3.${name}`) as number;
  const layers = fact('block_count');
  const width = fact('embedding_length');
  const inside = fact('feed_forward_length');
  const heads = fact('attention.head_count');
  const head = fact('attention.key_length');
  const epsilon = fraction('epsilon', fact('attention.layer_norm_rms_epsilon'));

  const layout: Layout = { bytes: 0, parts: [], table: find('token_embd.weight') };
  const place = (bytes: number) => {
    const at = layout.bytes;
    layout.bytes += Math.ceil(bytes / 16) * 16;
    return at;
  };
  const weights: Bytes[] = [];
  const steps: Bytes[] = [];

  function find(name: string): Tensor {
    const tensor = tensors.find((each) => each.name === name);
    if (!tensor) throw new Error(`the model has no ${name}.`);
    return tensor;
  }
  /** Multiplies with a table of the model. */
  function times(name: string, input: string, output: string): string {
    const tensor = find(name);
    const { width: from, rows: to } = tensor;
    const bits = tensor.type === TYPES.fours.id ? 4 : 8; // what is finer than 4 bits stays finer
    const blocks = from / BLOCK;
    const size = (BLOCK * bits) / 8;
    const part: Part = { tensor, bits, to: place(to * blocks * size), scales: place(4 * to * blocks) };
    layout.parts.push(part);
    weights.push(outside(name, BYTE, [to, blocks, size], FILE, part.to, to * blocks * size));
    weights.push(outside(`${name}/scales`, FLOAT, [to, blocks], FILE, part.scales, 4 * to * blocks));
    // Level 4 lets the runtime round what goes in to whole numbers, which is faster on most GPUs.
    const settings: [string, number][] = [['K', from], ['N', to], ['bits', bits], ['block_size', BLOCK], ['accuracy_level', 4]];
    steps.push(step('MatMulNBits', [input, name, `${name}/scales`], output, settings, undefined, MICROSOFT));
    return output;
  }
  /** Brings a list of numbers to the same length. The model has learned how long each of them should be then. */
  function even(name: string, input: string, output: string): string {
    const tensor = find(name);
    const to = place(tensor.bytes);
    layout.parts.push({ tensor, to, scales: 0 });
    weights.push(outside(name, FLOAT, [tensor.width], FILE, to, tensor.bytes));
    steps.push(step('SimplifiedLayerNormalization', [input, name], output, [epsilon]));
    return output;
  }

  steps.push(
    constant('all heads', [0, 0, heads, head]),
    constant('one list', [0, 0, heads * head]),
    constant('for the heads', [heads * head, head, head]),
    constant('halves', [inside, inside]),
  );
  for (const kind of ['near', 'far'] as const) {
    const [cos, sin] = turns(facts, kind, head);
    steps.push(constant(`${kind}/cos`, [...cos], FLOAT, [MOST_POSITIONS, head / 2]), constant(`${kind}/sin`, [...sin], FLOAT, [MOST_POSITIONS, head / 2]));
  }

  let now = 'pieces';
  for (let i = 0; i < layers; i++) {
    const [model, mine] = [`blk.${i}`, `${i}`];
    // Every so many layers, there is one that can look back further.
    const kind = (i + 1) % fact('attention.sliding_window_pattern') ? 'near' : 'far';
    const look = times(`${model}.attn_qkv.weight`, even(`${model}.attn_norm.weight`, now, `${mine}/calm`), `${mine}/look`);
    steps.push(
      step('Split', [look, 'for the heads'], [`${mine}/q`, `${mine}/k`, `${mine}/v`], [['axis', 2]]),
      step('Reshape', [`${mine}/q`, 'all heads'], `${mine}/q heads`),
      step('Reshape', [even(`${model}.attn_q_norm.weight`, `${mine}/q heads`, `${mine}/q even`), 'one list'], `${mine}/q list`),
    );
    even(`${model}.attn_k_norm.weight`, `${mine}/k`, `${mine}/k even`);
    steps.push(
      step(
        'GroupQueryAttention',
        [`${mine}/q list`, `${mine}/k even`, `${mine}/v`, `past.${i}.key`, `past.${i}.value`, 'last', 'total', `${kind}/cos`, `${kind}/sin`],
        [`${mine}/seen`, `present.${i}.key`, `present.${i}.value`],
        [['num_heads', heads], ['kv_num_heads', fact('attention.head_count_kv')], ['do_rotary', 1]],
        undefined,
        MICROSOFT,
      ),
    );
    times(`${model}.attn_output.weight`, `${mine}/seen`, `${mine}/looked`);
    steps.push(step('Add', [now, even(`${model}.post_attention_norm`, `${mine}/looked`, `${mine}/looked even`)], `${mine}/middle`));

    times(`${model}.ffn_up.weight`, even(`${model}.ffn_norm.weight`, `${mine}/middle`, `${mine}/calm again`), `${mine}/wide`);
    steps.push(
      step('Split', [`${mine}/wide`, 'halves'], [`${mine}/gate`, `${mine}/thought`], [['axis', 2]]),
      step('QuickGelu', [`${mine}/gate`], `${mine}/open`, [fraction('alpha', 1)], undefined, MICROSOFT),
      step('Mul', [`${mine}/open`, `${mine}/thought`], `${mine}/let through`),
    );
    times(`${model}.ffn_down.weight`, `${mine}/let through`, `${mine}/thoughts`);
    steps.push(step('Add', [`${mine}/middle`, even(`${model}.post_ffw_norm`, `${mine}/thoughts`, `${mine}/thoughts even`)], (now = `${mine}/end`)));
  }
  steps.push(
    ...['from', 'to', 'axis'].map((name, i) => constant(`newest/${name}`, [[-1, 2 ** 31, 1][i]!])),
    step('Slice', [now, 'newest/from', 'newest/to', 'newest/axis'], 'newest'),
  );
  times('output.weight', even('output_norm.weight', 'newest', 'newest even'), 'likely');
  steps.push(step('ArgMax', ['likely'], 'next', [['axis', 2], ['keepdims', 0]]));
  layout.parts.sort((a, b) => a.tensor.from - b.tensor.from);

  const memory = (name: string) => Array.from({ length: layers }, (_, i) => ['key', 'value'].map((kind) => `${name}.${i}.${kind}`)).flat();
  const remembers = (name: string) => value(name, FLOAT, [1, 1, 'known', head]);
  const graph = join([
    ...steps,
    block(2, 'plamo'),
    ...weights,
    block(INPUT, value('pieces', FLOAT, [1, 'new', width])),
    block(INPUT, value('last', INT32, [1])),
    block(INPUT, value('total', INT32, [1])),
    ...memory('past').map((name) => block(INPUT, remembers(name))),
    block(RESULT, value('next', INT64, [1, 1])),
    ...memory('present').map((name) => block(RESULT, remembers(name))),
  ]);
  const versions = [block(8, integer(2, 21)), block(8, join([block(1, MICROSOFT), integer(2, 1)]))];
  const plan = join([integer(1, 10), block(GRAPH, graph), ...versions]);
  return { plan, layout, shape: { layers, width, remembered: head }, results: ['next', ...memory('present')] };
}

/**
 * How the model knows which word came when: it turns pairs of numbers, further with every position. Some layers do that more
 * slowly, so that they can tell positions apart that are far away from each other.
 */
function turns(facts: Head['facts'], kind: 'near' | 'far', head: number): [cos: Float32Array, sin: Float32Array] {
  const fact = (name: string) => facts.get(`plamo3.rope.${name}`) as number;
  const pairs = head / 2;
  const base = fact(kind === 'near' ? 'freq_base_swa' : 'freq_base');
  const speeds = Float32Array.from({ length: pairs }, (_, i) => 1 / base ** (i / pairs));
  let strength = 1;
  if (kind === 'far') {
    const factor = fact('scaling.factor');
    const pairAt = (beta: number) => (pairs * Math.log(fact('scaling.original_context_length') / (beta * 2 * Math.PI))) / Math.log(base);
    const [low, high] = [pairAt(fact('scaling.yarn_beta_fast')), pairAt(fact('scaling.yarn_beta_slow'))];
    for (let i = 0; i < pairs; i++) {
      const slowed = Math.min(1, Math.max(0, (i - low) / (high - low)));
      speeds[i]! *= slowed / factor + (1 - slowed);
    }
    strength = 0.1 * Math.log(factor) + 1;
  }
  const all = (turn: (angle: number) => number) =>
    Float32Array.from({ length: MOST_POSITIONS * pairs }, (_, i) => strength * turn(Math.floor(i / pairs) * speeds[i % pairs]!));
  return [all(Math.cos), all(Math.sin)];
}
