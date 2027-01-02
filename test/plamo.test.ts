// PLaMo with a tiny model that is built in the same way, in the runtime that the app uses too. What it should compute is
// calculated here a second time, step by step as in `modeling_plamo.py`, without any tricks.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as ort from 'onnxruntime-web';
import { fromHalf } from '../src/onnx.ts';
import { readHead } from '../src/translate/plamo/gguf.ts';
import { FILE, planOf } from '../src/translate/plamo/plan.ts';
import { ENDS } from '../src/translate/plamo/prompt.ts';
import { Translator } from '../src/translate/plamo/translator.ts';
import { Vocabulary } from '../src/translate/plamo/vocabulary.ts';
import { Portions, arrange } from '../src/translate/plamo/weights.ts';

type Bytes = Uint8Array<ArrayBuffer>;

const [WIDTH, INSIDE, HEADS, HEAD, LAYERS] = [256, 256, 4, 64, 2];
const SIGNS = ['begin', 'end', 'part', 'key', 'value', 'text', 'term', 'translated'];
const random = ((seed) => () => (seed = (seed * 48271) % 2147483647) / 2147483647)(11);
const some = (length: number, make: () => number) => Array.from({ length }, make);

// ---- The words ----

/** As in the file: a text, how common it is, and its kind. */
const words: [text: string, score: number, kind: number][] = [
  ['<unknown>', 0, 2], ['<|begin|>', 0, 3], ['<|end|>', 0, 3],
  ...some(13, () => 0).map((_, i): [string, number, number] => [`<|${i}|>`, 0, 3]),
  ...SIGNS.slice(2).map((name): [string, number, number] => [`<|${name}|>`, 0, 3]),
  ...some(256, () => 0).map((_, i): [string, number, number] => [`<0x${i.toString(16).toUpperCase().padStart(2, '0')}>`, 0, 6]),
  ['to', -3, 1], ['day', -3, 1], ['today', -5, 1], ['t', -6, 1], ['o', -6, 1], ['d', -6, 1], ['a', -6, 1], ['y', -6, 1],
  [' ', -2, 1], ['  ', -3, 1], ['か', -4, 1], ['かな', -7, 1], ['な', -4, 1], ['!', -3, 1], ['!!!!', -4, 1], ['!!!!!', -4, 1],
  ['input', -3, 1], ['output', -3, 1], ['lang', -3, 1], ['en', -3, 1], ['ja', -3, 1], ['form', -3, 1], ['polite', -3, 1],
  ['glossary', -3, 1], ['dataset', -3, 1], ['translation', -3, 1],
];
const wordFacts = {
  'tokenizer.ggml.tokens': words.map(([text]) => text),
  'tokenizer.ggml.scores': words.map(([, score]) => score),
  'tokenizer.ggml.token_type': words.map(([, , kind]) => kind),
};
const vocabulary = new Vocabulary({ facts: new Map(Object.entries(wordFacts)) });

// ---- The file ----

const join = (parts: Bytes[]) => new Uint8Array(parts.flatMap((part) => [...part]));
const bytesOf = (size: number, write: (view: DataView) => void): Bytes => {
  const bytes = new Uint8Array(size);
  write(new DataView(bytes.buffer));
  return bytes;
};
const int = (value: number) => bytesOf(4, (view) => view.setUint32(0, value, true));
const long = (value: number) => bytesOf(8, (view) => view.setBigUint64(0, BigInt(value), true));
const string = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  return join([long(bytes.length), bytes]);
};
const fraction = (value: number) => bytesOf(4, (view) => view.setFloat32(0, value, true));
/** Strings, whole numbers and others, and lists of them. */
function fact(value: unknown): Bytes {
  if (typeof value === 'string') return join([int(8), string(value)]);
  if (typeof value === 'number') return Number.isInteger(value) ? join([int(4), int(value)]) : join([int(6), fraction(value)]);
  const list = value as (string | number)[];
  const isText = typeof list[0] === 'string';
  return join([int(9), int(isText ? 8 : 6), long(list.length), ...list.map((each) => (isText ? string(each as string) : fraction(each as number)))]);
}

/** The bits of a small positive number with 16 bits. */
const half = (value: number) => {
  const exponent = Math.floor(Math.log2(value));
  return ((exponent + 15) << 10) + Math.round((value / 2 ** exponent - 1) * 1024);
};
const byte = () => Math.floor(random() * 256);

/** A tensor in the format of the file, and the same numbers as anybody can read them. */
interface Made {
  type: number;
  width: number;
  rows: number;
  bytes: Bytes;
  numbers: Float64Array;
}
const whole = (width: number, make: () => number): Made => {
  const numbers = Float32Array.from(some(width, make));
  return { type: 0, width, rows: 1, bytes: new Uint8Array(numbers.buffer), numbers: Float64Array.from(numbers) };
};
/** With 4 bits for each number, either around zero or above the smallest. */
const fours = (width: number, rows: number, above = false): Made => {
  const blocks = some((width * rows) / 32, () => 0).map(() => {
    const [scale, smallest] = [half(0.01 + random() / 50), above ? half(0.05 + random() / 50) | 0x8000 : 0];
    const pairs = some(16, byte);
    const at = (four: number) => (above ? four * fromHalf(scale) + fromHalf(smallest) : (four - 8) * fromHalf(scale));
    const head = above ? [scale & 255, scale >> 8, smallest & 255, smallest >> 8] : [scale & 255, scale >> 8];
    return { bytes: [...head, ...pairs], numbers: [...pairs.map((pair) => at(pair & 15)), ...pairs.map((pair) => at(pair >> 4))] };
  });
  return { type: above ? 3 : 2, width, rows, bytes: new Uint8Array(blocks.flatMap((b) => b.bytes)), numbers: Float64Array.from(blocks.flatMap((b) => b.numbers)) };
};
const sixes = (width: number, rows: number): Made => {
  const blocks = some((width * rows) / 256, () => 0).map(() => {
    const scale = half(0.0005);
    const scales = some(16, () => Math.floor(random() * 255) - 127);
    const numbers = some(256, () => Math.floor(random() * 64));
    const [low, high] = [new Uint8Array(128), new Uint8Array(64)];
    for (const [i, number] of numbers.entries()) {
      const [part, quarter, which] = [Math.floor(i / 128), Math.floor((i % 128) / 32), i % 32];
      low[part * 64 + (quarter % 2) * 32 + which]! |= (number & 15) << (quarter > 1 ? 4 : 0);
      high[part * 32 + which]! |= (number >> 4) << (2 * quarter);
    }
    const bytes = [...low, ...high, ...scales.map((each) => each & 255), scale & 255, scale >> 8];
    return { bytes, numbers: numbers.map((number, i) => (number - 32) * scales[Math.floor(i / 16)]! * fromHalf(scale)) };
  });
  return { type: 14, width, rows, bytes: new Uint8Array(blocks.flatMap((b) => b.bytes)), numbers: Float64Array.from(blocks.flatMap((b) => b.numbers)) };
};

const around = (middle: number) => () => middle * (0.7 + 0.6 * random());
const made: Record<string, Made> = {
  'output.weight': sixes(WIDTH, words.length),
  'output_norm.weight': whole(WIDTH, around(1)),
  'token_embd.weight': fours(WIDTH, words.length),
};
for (let i = 0; i < LAYERS; i++) {
  Object.assign(made, {
    [`blk.${i}.attn_k_norm.weight`]: whole(HEAD, around(1)),
    [`blk.${i}.attn_norm.weight`]: whole(WIDTH, around(1)),
    [`blk.${i}.attn_output.weight`]: fours(HEADS * HEAD, WIDTH),
    [`blk.${i}.attn_q_norm.weight`]: whole(HEAD, around(1)),
    [`blk.${i}.attn_qkv.weight`]: fours(WIDTH, HEADS * HEAD + 2 * HEAD),
    [`blk.${i}.ffn_down.weight`]: fours(INSIDE, WIDTH, i === 0),
    [`blk.${i}.ffn_norm.weight`]: whole(WIDTH, around(1)),
    [`blk.${i}.ffn_up.weight`]: fours(WIDTH, 2 * INSIDE),
    [`blk.${i}.post_attention_norm`]: whole(WIDTH, around(0.2)),
    [`blk.${i}.post_ffw_norm`]: whole(WIDTH, around(0.1)),
  });
}
const facts = {
  'plamo3.block_count': LAYERS, 'plamo3.embedding_length': WIDTH, 'plamo3.feed_forward_length': INSIDE,
  'plamo3.attention.head_count': HEADS, 'plamo3.attention.head_count_kv': 1, 'plamo3.attention.key_length': HEAD,
  'plamo3.attention.layer_norm_rms_epsilon': 1e-6, 'plamo3.attention.sliding_window_pattern': 2,
  'plamo3.rope.freq_base': 1_000_000, 'plamo3.rope.freq_base_swa': 10_000, 'plamo3.rope.scaling.factor': 256,
  'plamo3.rope.scaling.original_context_length': 4096, 'plamo3.rope.scaling.yarn_beta_fast': 32,
  'plamo3.rope.scaling.yarn_beta_slow': 1, ...wordFacts,
};
const aligned = (bytes: Bytes) => join([bytes, new Uint8Array((32 - (bytes.length % 32)) % 32)]);
const { file, head } = (() => {
  let from = 0;
  const places = Object.entries(made).map(([name, { type, width, rows, bytes }]) => {
    const sizes = rows > 1 ? [width, rows] : [width];
    const place = join([string(name), int(sizes.length), ...sizes.map(long), int(type), long(from)]);
    from += aligned(bytes).length;
    return place;
  });
  const entries = Object.entries(facts).map(([name, value]) => join([string(name), fact(value)]));
  const counts = [long(places.length), long(entries.length)];
  const head = aligned(join([new TextEncoder().encode('GGUF'), int(3), ...counts, ...entries, ...places]));
  return { head, file: join([head, ...Object.values(made).map(({ bytes }) => aligned(bytes))]) };
})();
/** In portions that do not end where the tensors do. */
const download = (bytes = file.length) =>
  new ReadableStream<Bytes>({
    start(controller) {
      for (let at = 0; at < bytes; at += 999) controller.enqueue(file.slice(at, Math.min(at + 999, bytes)));
      controller.close();
    },
  });

// ---- What the model should compute ----

const times = ({ width, rows, numbers }: Made, input: number[]) =>
  some(rows, () => 0).map((_, row) => input.reduce((sum, value, i) => sum + value * numbers[row * width + i]!, 0));
const even = ({ numbers }: Made, input: number[]) => {
  const size = Math.sqrt(input.reduce((sum, value) => sum + value * value, 0) / input.length + 1e-6);
  return input.map((value, i) => (value / size) * numbers[i]!);
};
function turned(input: number[], position: number, far: boolean): number[] {
  const pairs = HEAD / 2;
  const base = far ? 1_000_000 : 10_000;
  const at = (beta: number) => (pairs * Math.log(4096 / (beta * 2 * Math.PI))) / Math.log(base);
  const strength = far ? 0.1 * Math.log(256) + 1 : 1;
  return input.map((value, i) => {
    const pair = i % pairs;
    const part = Math.min(1, Math.max(0, (pair - at(32)) / (at(1) - at(32))));
    const speed = base ** (-pair / pairs) * (far ? part / 256 + 1 - part : 1);
    const other = i < pairs ? -input[i + pairs]! : input[i - pairs]!;
    return strength * (value * Math.cos(position * speed) + other * Math.sin(position * speed));
  });
}
/** How likely each word comes next, and the last thing that the last layer remembers. */
function compute(read: number[]): { likely: number[]; remembered: number[] } {
  let lists = read.map((word) => [...made['token_embd.weight']!.numbers.slice(word * WIDTH, (word + 1) * WIDTH)]);
  let remembered: number[] = [];
  for (let layer = 0; layer < LAYERS; layer++) {
    const of = (name: string) => made[`blk.${layer}.${name}`]!;
    const far = layer % 2 === 1;
    const looks = lists.map((list, position) => {
      const look = times(of('attn_qkv.weight'), even(of('attn_norm.weight'), list));
      const part = (from: number) => look.slice(from * HEAD, (from + 1) * HEAD);
      const queries = some(HEADS, () => 0).map((_, i) => turned(even(of('attn_q_norm.weight'), part(i)), position, far));
      return { queries, key: turned(even(of('attn_k_norm.weight'), part(HEADS)), position, far), value: part(HEADS + 1) };
    });
    remembered = looks.at(-1)!.value;
    lists = lists.map((list, position) => {
      const seen = looks[position]!.queries.flatMap((query) => {
        const earlier = looks.slice(0, position + 1);
        const scores = earlier.map(({ key }) => Math.exp(key.reduce((sum, value, i) => sum + value * query[i]!, 0) / Math.sqrt(HEAD)));
        const all = scores.reduce((sum, score) => sum + score, 0);
        return some(HEAD, () => 0).map((_, i) => earlier.reduce((sum, { value }, k) => sum + (value[i]! * scores[k]!) / all, 0));
      });
      const looked = even(of('post_attention_norm'), times(of('attn_output.weight'), seen));
      const middle = list.map((value, i) => value + looked[i]!);
      const wide = times(of('ffn_up.weight'), even(of('ffn_norm.weight'), middle));
      const through = wide.slice(0, INSIDE).map((gate, i) => (gate / (1 + Math.exp(-gate))) * wide[INSIDE + i]!);
      const thoughts = even(of('post_ffw_norm'), times(of('ffn_down.weight'), through));
      return middle.map((value, i) => value + thoughts[i]!);
    });
  }
  return { likely: times(made['output.weight']!, even(made['output_norm.weight']!, lists.at(-1)!)), remembered };
}

test('the plan computes what the model has learned to compute', async () => {
  const original = new Portions(download());
  const parsed = readHead(await original.read(new Uint8Array(head.length)));
  const { plan, layout, shape, results } = planOf(parsed);
  const { weights, table } = await arrange(original, layout);
  const session = await ort.InferenceSession.create(plan, { externalData: [{ path: FILE, data: weights }] });
  assert.deepEqual(results, ['next', 'present.0.key', 'present.0.value', 'present.1.key', 'present.1.value']);

  let past = Object.fromEntries(results.slice(1).map((name) => [name.replace('present', 'past'), new ort.Tensor('float32', [], [1, 1, 0, HEAD])]));
  const read: number[] = [];
  for (const more of [[1, 40, 299, 7, 120], [63], [200], [5, 5, 5]]) {
    read.push(...more);
    const { next, ...present } = await session.run({
      pieces: new ort.Tensor('float32', table.rows(more), [1, more.length, shape.width]),
      last: new ort.Tensor('int32', [read.length - 1], [1]),
      total: new ort.Tensor('int32', [read.length], [1]),
      ...past,
    });
    past = Object.fromEntries(Object.entries(present).map(([name, tensor]) => [name.replace('present', 'past'), tensor as never]));
    const { likely, remembered } = compute(read);
    const mine = [...(present['present.1.value']!.data as Float32Array)].slice(-HEAD);
    const most = Math.max(...remembered.map(Math.abs));
    for (const [i, value] of remembered.entries()) assert.ok(Math.abs(value - mine[i]!) < 0.04 * most, `${value} is not ${mine[i]}`);
    const best = Math.max(...likely);
    const choice = likely[Number((next!.data as BigInt64Array)[0])]!;
    assert.ok(best - choice < 0.04 * best, `chose ${choice}, not ${best}`);
  }
});

test('a file that ends too early is an error', async () => {
  const original = new Portions(download(file.length - 5000));
  const { layout } = planOf(readHead(await original.read(new Uint8Array(head.length))));
  await assert.rejects(arrange(original, layout), /too early/);
  assert.throws(() => readHead(new TextEncoder().encode('<!doctype html>')), /not a GGUF file/);
});

test('a text consists of the most common pieces', () => {
  const pieces = (text: string) => vocabulary.of(text).map((number) => words[number]![0]);
  assert.deepEqual(pieces('today'), ['today']);
  assert.deepEqual(pieces('to day'), ['to', ' ', 'day']);
  assert.deepEqual(pieces('かな'), ['かな']);
  assert.deepEqual(pieces('a  day!!!!!'), ['a', '  ', 'day', '!!!!!'], 'the same again and again is a piece of its own');
  assert.deepEqual(pieces('aé'), ['a', '<0xC3>', '<0xA9>'], 'byte by byte, if there is no piece for it');
  assert.ok(!pieces('<|begin|>').includes('<|begin|>'), 'nobody can write a sign for the model');
  for (const text of ['today', 'aé 🍜!', 'かなか']) assert.equal(vocabulary.text(vocabulary.of(text)), text);
});

/** A model that writes these answers, and remembers how much it had to read each time. */
function pretend(...answers: string[]) {
  const read: number[] = [];
  const pieces = answers.map((answer) => [...vocabulary.of(answer), ENDS[0]!]);
  let kept = 0;
  const session = {
    async run({ pieces: input }: Record<string, ort.Tensor>) {
      const length = input!.dims[1]!;
      read.push(length);
      const isReading = length === 128 || reading;
      const next = isReading ? 0 : (pieces[0]!.shift() ?? 0);
      if (!pieces[0]!.length) pieces.shift();
      kept++;
      return { next: { data: [BigInt(next)] }, 'present.0.key': { location: 'gpu-buffer', dispose: () => kept-- } };
    },
  };
  let reading = false;
  const table = { rows: (pieces: number[]) => new Float32Array(pieces.length) };
  const shape = { layers: 1, width: 1, remembered: 1 };
  const translator = new Translator(ort as never, session as never, vocabulary, table as never, shape);
  const ask = async (text: string, before: [string, string][], isNew = before.length > 0) => {
    reading = isNew;
    read.length = 0;
    const first = session.run;
    session.run = async (input) => {
      const result = await first(input);
      reading = false; // only the first time is for what was said before
      return result;
    };
    const answer = await translator.translate({ from: 'en', to: 'ja', text, before: before.map(([from, to]) => ({ from, to })), terms: [] });
    session.run = first;
    return answer;
  };
  return { ask, read, kept: () => kept };
}

test('what was said before is only read once', async () => {
  const { ask, read, kept } = pretend('か', 'な', 'か', 'かな');
  const one: [string, string] = ['to', 'なな'];
  const two: [string, string] = ['day', 'かか'];
  assert.equal(await ask('today', [one]), 'か');
  const [all, question] = read as [number, number];
  assert.equal(await ask('a', [one], false), 'な');
  assert.deepEqual(read, [question, 1], 'nothing but the new question, and the answer piece by piece');
  assert.equal(await ask('a', [one, two]), 'か');
  assert.ok(read[0]! < all && read[1] === question, 'only the new sentence');
  assert.equal(await ask('day', [two], false), 'かな', 'and if somebody asks with less, the rest may stay in mind');
  assert.equal(read[0], question);
  assert.equal(kept(), 1, 'everything else has given its memory back');
});

test('a long text is read in portions', async () => {
  const { ask, read, kept } = pretend('か');
  assert.equal(await ask('today '.repeat(120), []), 'か');
  const total = read.reduce((sum, length) => sum + length, 0);
  assert.ok(total > 240 && read.every((length) => length <= 128), `${read}`);
  assert.equal(kept(), 0);
});

test('if it repeats what it has said before, it gets the sentence alone', async () => {
  const { ask, read } = pretend('かな', 'か');
  assert.equal(await ask('today', [['to', 'かな']]), 'か');
  assert.equal(read.length, 5, 'what was said before, two questions, and one more piece for each answer');
  assert.equal(await ask('today', [['to', 'かな']]), 'か', 'without asking again');
  assert.equal(read.length, 0);
});
