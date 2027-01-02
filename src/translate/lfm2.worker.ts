// Runs LFM2-350M-ENJP-MT by Liquid AI on the GPU, a small language model that only translates between English and Japanese.
// It does that much better than the models of Firefox, but it is three times the download.

import { Tokenizer } from '@huggingface/tokenizers';
import * as ort from 'onnxruntime-web/jspi';
import runtimeModule from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.mjs?url';
import runtimeWasm from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.wasm?url';
import type { Language } from '../../shared/languages.ts';
import { keepFirefoxLooking } from '../speech/firefox-gpu.ts';
import { LargeFiles, type LargeFile } from '../speech/pieces.ts';
import { Unreachable, asScript, discard, loadFile, loadOnce, type News } from '../steady-fetch.ts';
import type { TranslationRequest, TranslationResponse } from './firefox.worker.ts';
import { FILE, MOST_POSITIONS, smallerPlan } from './lfm2/plan.ts';
import { question, tidy } from './lfm2/text.ts';
import { arrange } from './lfm2/weights.ts';
import { sentencesIn } from './phrases.ts';

/** Pinned to a commit so that the model cannot change under us. */
const MODEL = 'https://huggingface.co/onnx-community/LFM2-350M-ENJP-MT-ONNX/resolve/29e6195eb1f63ddb3fa29c320edd4f4b25fa4ae7';
const WEIGHTS: LargeFile = { url: `${MODEL}/onnx/model_q4f16.onnx_data`, bytes: 312_342_528 };
/** The token that ends its answer. */
const END = 7;
/** So many sentences are remembered. A caption that grows still begins with the same ones. */
const REMEMBERED = 50;

interface Model {
  tokenizer: Tokenizer;
  session: ort.InferenceSession;
  /** How long a sentence takes, in milliseconds. */
  pace: number;
}
type State = Record<string, ort.Tensor>;

let loading: Promise<Model> | undefined;

async function load(news: News): Promise<Model> {
  if (navigator.userAgent.includes('Firefox/')) keepFirefoxLooking();
  const ours = (file: string) => loadFile(new URL(file, self.location.origin).href, (trouble) => news(0, trouble));
  const theirs = (file: string) => loadOnce(`${MODEL}/${file}`, 'translation-models', news);
  const [script, binary, original, ...settings] = await Promise.all([
    ours(runtimeModule),
    ours(runtimeWasm),
    theirs('onnx/model_q4f16.onnx'),
    theirs('tokenizer.json'),
    theirs('tokenizer_config.json'),
  ]);
  // Without space to keep it, or in a private window, it is downloaded again the next time.
  const store = await caches.open('better-translation').catch(() => undefined);
  let before = 0;
  const files = new LargeFiles(store, (loaded, _total, trouble) => {
    news(Math.max(0, loaded - before), trouble);
    before = Math.max(before, loaded);
  });
  await files.keepFirst([[WEIGHTS]]);

  ort.env.wasm.wasmPaths = { mjs: asScript(script) };
  ort.env.wasm.wasmBinary = binary;
  ort.env.wasm.numThreads = 1; // the GPU does the work
  ort.env.webgpu.powerPreference = 'high-performance';
  const { plan, layout, results } = smallerPlan(original);
  const weights = await arrange(files.open(WEIGHTS).body!, layout);
  const session = await ort.InferenceSession.create(plan, {
    executionProviders: ['webgpu'],
    // By itself, the runtime merges steps until one of them needs 10 buffers. Firefox on a Mac only allows 9, and every
    // browser at least 8. Like this, none needs more than that.
    graphOptimizationLevel: 'basic',
    externalData: [{ path: FILE, data: weights }],
    // What it keeps in mind never leaves the GPU.
    preferredOutputLocation: Object.fromEntries(results.map((name) => [name, name === 'next' ? 'cpu' : 'gpu-buffer'])),
  });
  discard(weights);
  const [json, config] = settings.map((file) => JSON.parse(new TextDecoder().decode(file)));
  const model = { tokenizer: new Tokenizer(json, config), session, pace: 0 };

  // Some GPU drivers compute wrong results without reporting an error. And the first time takes longer.
  const greeting = await write(model, 'Good morning, everyone.', 'ja');
  if (!/おはよう/.test(greeting)) throw new Error(`the self-test failed: it wrote "${greeting}".`);
  const startedAt = performance.now();
  await write(model, 'I will send you the documents by Friday.', 'ja');
  return { ...model, pace: performance.now() - startedAt };
}

/** Always takes the most likely part of a word. */
async function write({ tokenizer, session }: Model, text: string, to: Language): Promise<string> {
  let next = tokenizer.encode(question(text, to), { add_special_tokens: false }).ids;
  const most = Math.min(MOST_POSITIONS, 4 * next.length); // or it might never stop
  const written: number[] = [];
  const parts = session.inputNames.filter((name) => name.startsWith('past'));
  let state: State = Object.fromEntries(parts.map((name) => [name, nothing(name)]));
  try {
    for (let known = 0; known + next.length < most; ) {
      const ids = new ort.Tensor('int64', BigInt64Array.from(next, BigInt), [1, next.length]);
      known += next.length;
      const mask = new ort.Tensor('int64', new BigInt64Array(known).fill(1n), [1, known]);
      const { next: choice, ...results } = await session.run({ input_ids: ids, attention_mask: mask, ...state });
      release(state);
      state = Object.fromEntries(Object.entries(results).map(([name, tensor]) => [asPast(name), tensor]));
      const token = Number((choice!.data as BigInt64Array)[0]);
      if (token === END) break;
      written.push(token);
      next = [token];
    }
  } finally {
    release(state);
  }
  return tidy(tokenizer.decode(written, { skip_special_tokens: true }), text, to);
}

/** What it has in mind before the first word. */
const nothing = (name: string) =>
  name.startsWith('past_conv') ? new ort.Tensor('float32', new Float32Array(3 * 1024), [1, 1024, 3])
  : new ort.Tensor('float32', new Float32Array(), [1, 8, 0, 64]);

/** What comes out after one part of a word goes in again with the next one. */
const asPast = (name: string) => name.replace('present_conv', 'past_conv').replace('present.', 'past_key_values.');

/** The memory of a GPU is not tidied up by itself. */
const release = (state: State) => Object.values(state).forEach((tensor) => tensor.location === 'gpu-buffer' && tensor.dispose());

const remembered = new Map<string, string>();

/** Sentence by sentence, as it has learned it. */
async function translate(model: Model, text: string, to: Language): Promise<string> {
  const translations: string[] = [];
  for (const sentence of sentencesIn(text).map((each) => each.trim())) {
    const key = `${to} ${sentence}`;
    const translation = remembered.get(key) ?? (await write(model, sentence, to));
    remembered.delete(key); // so that it becomes the newest
    remembered.set(key, translation);
    translations.push(translation);
  }
  for (const key of remembered.keys()) if (remembered.size > REMEMBERED) remembered.delete(key);
  return translations.filter(Boolean).join(to === 'ja' ? '' : ' ');
}

/** The GPU can only do one thing at a time. */
let turn: Promise<unknown> = Promise.resolve();

self.onmessage = ({ data: { id, to, text } }: MessageEvent<TranslationRequest>) => {
  const reply = (message: TranslationResponse) => self.postMessage(message);
  let bytes = 0;
  let toldAt = 0;
  loading ??= load((more, trouble) => {
    bytes += more;
    if (!trouble && performance.now() - toldAt < 500) return;
    toldAt = performance.now();
    reply({ id, bytes, trouble });
  });
  loading.catch(() => (loading = undefined)); // so that the next request tries again
  turn = Promise.all([loading, turn]).then(async ([model]) => {
    reply({ id, text: text ? await translate(model, text, to) : '', pace: model.pace });
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    reply({ id, error: message, unreachable: error instanceof Unreachable });
  });
};
