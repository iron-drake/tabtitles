// Runs the translation engine and models of Firefox, which work in any browser. All on the CPU, so
// they do not slow down a speech model on the GPU.

import type { Language } from '../../shared/languages.ts';
import { discard, loadFile, loadOnce, type News } from '../steady-fetch.ts';
import { loadBergamot, type Bergamot, type Memory } from './bergamot-translator.js';
import type { Context } from './translator.ts';
import wasmUrl from './bergamot-translator.wasm?url';

/** Without a text, it only loads what it takes to translate from one language to the other. */
export type TranslationRequest = { id: number; from: Language; to: Language; text?: string } & Partial<Context>;
export type TranslationResponse =
  /** Some also say how many milliseconds a sentence takes. */
  | { id: number; text: string; pace?: number }
  /** `unreachable` if a model could not be downloaded, so there is nothing wrong with the model or this device. */
  | { id: number; error: string; unreachable?: boolean }
  /** While it loads: how much there is by now, or that the connection broke off. */
  | { id: number; bytes: number; trouble: boolean };

/**
 * A copy of Mozilla's models, pinned to a version whose files are the same as Mozilla's by their checksums.
 * Mozilla's own store does not let other websites load them.
 */
const STORE = 'https://huggingface.co/midudev/firefox-translations/resolve/6f6acd72c26975a06a8e61b72d1fbacbd184c23f';
const ALIGNMENT = { model: 256, lex: 64, vocab: 64, srcvocab: 64, trgvocab: 64 };
type Kind = keyof typeof ALIGNMENT;

function filesFor(pair: string): [Kind, string][] {
  const folder = pair.replace('no', 'nb'); // Bokmål
  const name = folder.replace('-', '');
  const vocabularies: Kind[] = ['en-ja', 'en-ko', 'en-zh'].includes(pair) ? ['srcvocab', 'trgvocab'] : ['vocab'];
  return [
    ['model', `${STORE}/${folder}/model.${name}.intgemm.alphas.bin`],
    ['lex', `${STORE}/${folder}/lex.50.50.${name}.s2t.bin`],
    ...vocabularies.map((kind): [Kind, string] => [kind, `${STORE}/${folder}/${kind}.${name}.spm`]),
  ];
}

const CONFIG = `
beam-size: 1
normalize: 1.0
word-penalty: 0
max-length-break: 128
mini-batch-words: 1024
workspace: 128
max-length-factor: 2.0
skip-cost: true
cpu-threads: 0
quiet: true
quiet-translation: true
gemm-precision: int8shiftAlphaAll
alignment: soft
`;

let engine: ReturnType<typeof startEngine> | undefined;
const loaded = new Map<string, Promise<object>>();

function getEngine() {
  engine ??= startEngine();
  engine.catch(() => (engine = undefined)); // so that the next request tries again
  return engine;
}

async function startEngine() {
  const wasmBinary = await loadFile(wasmUrl);
  const bergamot = await new Promise<Bergamot>((resolve, reject) => {
    const started = loadBergamot({
      wasmBinary,
      INITIAL_MEMORY: 41_943_040, // it grows as needed
      print() {},
      onAbort: reject,
      onRuntimeInitialized: () => setTimeout(() => resolve(started)), // "started" is only assigned after this
    });
  });
  return { bergamot, service: new bergamot.BlockingService({ cacheSize: 0 }) }; // there can only be one
}

/** Every model translates from or to English, so other pairs take two. */
const steps = (from: Language, to: Language) => (from === 'en' || to === 'en' ? [`${from}-${to}`] : [`${from}-en`, `en-${to}`]);

/** The models that somebody waits for come one after the other, so that the first language is ready soon. */
let queue: Promise<unknown> = Promise.resolve();

function load(pair: string, news: News): Promise<object> {
  const existing = loaded.get(pair);
  if (existing) return existing;
  const model = queue.then(() => loadModel(pair, news));
  queue = model.catch(() => loaded.delete(pair)); // so that the next request tries again
  loaded.set(pair, model);
  return model;
}

async function loadModel(pair: string, news: News): Promise<object> {
  const files = filesFor(pair);
  const contents: Uint8Array<ArrayBuffer>[] = [];
  for (const [, url] of files) contents.push(await loadOnce(url, 'translation-models', news));
  const { bergamot } = await getEngine();
  const memory: Partial<Record<Kind, Memory>> = {};
  files.forEach(([kind], i) => {
    memory[kind] = new bergamot.AlignedMemory(contents[i]!.length, ALIGNMENT[kind]);
    memory[kind].getByteArrayView().set(contents[i]!);
    discard(contents[i]!);
  });
  const vocabularies = new bergamot.AlignedMemoryList();
  for (const kind of ['vocab', 'srcvocab', 'trgvocab'] as const) if (memory[kind]) vocabularies.push_back(memory[kind]);
  const [from, to] = pair.split('-') as [string, string];
  return new bergamot.TranslationModel(from, to, CONFIG, memory.model!, memory.lex!, vocabularies, null);
}

async function translate(text: string, model: object): Promise<string> {
  const { bergamot, service } = await getEngine();
  const texts = new bergamot.VectorString();
  const options = new bergamot.VectorResponseOptions();
  texts.push_back(text);
  options.push_back({ qualityScores: false, alignment: false, html: false });
  const responses = service.translate(model, texts, options);
  const translation = responses.get(0).getTranslatedText();
  for (const list of [texts, options, responses]) list.delete();
  return translation;
}

/** The engine takes the dot after a title for the end of a sentence, and makes two of "Thank you, Mr. Brown." */
const withoutTitleDots = (text: string) => text.replace(/\b(Mr|Mrs|Ms|Dr|Prof)\.(?= )/g, '$1');

/** The models write "yes." without a capital, and Latin marks in Japanese and Chinese. */
const tidy = (text: string, language: Language) =>
  ['ja', 'zh'].includes(language) ? text.replaceAll('?', '？').replaceAll('!', '！')
  : text.replace(/^\p{Ll}/u, (letter) => letter.toLocaleUpperCase(language));

self.onmessage = async ({ data: { id, from, to, text = '' } }: MessageEvent<TranslationRequest>) => {
  const reply = (message: TranslationResponse) => self.postMessage(message);
  let bytes = 0;
  let toldAt = 0;
  const news: News = (more, trouble) => {
    bytes += more;
    if (!trouble && performance.now() - toldAt < 500) return;
    toldAt = performance.now();
    reply({ id, bytes, trouble });
  };
  try {
    const pairs = steps(from, to);
    const models = await Promise.all(pairs.map((pair) => load(pair, news)));
    for (const [i, model] of models.entries()) {
      if (pairs[i]!.startsWith('en-')) text = withoutTitleDots(text);
      if (text) text = await translate(text, model);
    }
    reply({ id, text: tidy(text, to) });
  } catch (error) {
    reply({ id, error: error instanceof Error ? error.message : `the engine failed (${error})` });
  }
};
