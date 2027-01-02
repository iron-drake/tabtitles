// Runs PLaMo 3 Translate by Preferred Networks on the GPU, a small language model that only translates. It can read what was
// said before, so it understands what a sentence is about. The translators of browsers only get the sentence alone.

import * as ort from 'onnxruntime-web/jspi';
import runtimeModule from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.mjs?url';
import runtimeWasm from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.wasm?url';
import { keepFirefoxLooking } from '../speech/firefox-gpu.ts';
import { LargeFiles, type LargeFile } from '../speech/pieces.ts';
import { Unreachable, asScript, discard, loadFile, type News } from '../steady-fetch.ts';
import type { TranslationRequest, TranslationResponse } from './firefox.worker.ts';
import { readHead } from './plamo/gguf.ts';
import { FILE, planOf } from './plamo/plan.ts';
import { Translator } from './plamo/translator.ts';
import { Vocabulary } from './plamo/vocabulary.ts';
import { Portions, arrange } from './plamo/weights.ts';

/** From its makers, in the size for phones. Pinned to a commit so that the model cannot change under us. */
const MODEL: LargeFile = {
  url: 'https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF/resolve/437115d67f543bcf630eac1cdc0735f8cdee4b2e/plamo-3-translate-0.8b-Q4_0.gguf',
  bytes: 547_543_232,
};
/** So much of the file comes before the numbers. */
const HEAD = 2_609_344;

interface Model {
  translator: Translator;
  /** How long a sentence takes, in milliseconds. */
  pace: number;
}

let loading: Promise<Model> | undefined;

async function load(news: News): Promise<Model> {
  if (navigator.userAgent.includes('Firefox/')) keepFirefoxLooking();
  const ours = (file: string) => loadFile(new URL(file, self.location.origin).href, (trouble) => news(0, trouble));
  const [script, binary] = await Promise.all([ours(runtimeModule), ours(runtimeWasm)]);
  // Without space to keep it, or in a private window, it is downloaded again the next time.
  const store = await caches.open('better-translation').catch(() => undefined);
  let before = 0;
  const files = new LargeFiles(store, (loaded, _total, trouble) => {
    news(Math.max(0, loaded - before), trouble);
    before = Math.max(before, loaded);
  });
  await files.keepFirst([[MODEL]]);

  ort.env.wasm.wasmPaths = { mjs: asScript(script) };
  ort.env.wasm.wasmBinary = binary;
  ort.env.wasm.numThreads = 1; // the GPU does the work
  ort.env.webgpu.powerPreference = 'high-performance';
  const file = new Portions(files.open(MODEL).body!);
  const head = readHead(await file.read(new Uint8Array(HEAD)));
  const { plan, layout, shape, results } = planOf(head);
  const { weights, table } = await arrange(file, layout);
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
  const translator = new Translator(ort, session, new Vocabulary(head), table, shape);

  // Some GPU drivers compute wrong results without reporting an error. And the first time takes longer.
  const greeting = await translator.translate({ from: 'en', to: 'ja', text: 'Good morning, everyone.', before: [], terms: [] });
  if (!/おはよう/.test(greeting)) throw new Error(`the self-test failed: it wrote "${greeting}".`);
  const startedAt = performance.now();
  await translator.translate({ from: 'en', to: 'ja', text: 'I will send you the documents by Friday.', before: [], terms: [] });
  return { translator, pace: performance.now() - startedAt };
}

/** The GPU can only do one thing at a time. */
let turn: Promise<unknown> = Promise.resolve();

self.onmessage = ({ data: { id, text, ...question } }: MessageEvent<TranslationRequest>) => {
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
  turn = Promise.all([loading, turn]).then(async ([{ translator, pace }]) => {
    reply({ id, text: text ? await translator.translate({ before: [], terms: [], ...question, text }) : '', pace });
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    reply({ id, error: message, unreachable: error instanceof Unreachable });
  });
};
