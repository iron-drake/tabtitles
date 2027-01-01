// Runs TinyASR by Telegram: small models for a few languages each, and a detector that hears which language it is. The
// part of a model that listens can run on the GPU. Even a phone is fast enough without one. The engine for everything
// else is made by tools/tinyasr.

import type { Language, Pair } from '../../shared/languages.ts';
import { discard, forget, loadOnce, type News } from '../steady-fetch.ts';
import { cleanText } from './clean-text.ts';
import type { Plan } from './plans.ts';
import { expectedIn, fromHuggingFace, loadOurs, reply, serve, working, type Circumstances, type Transcript } from './serve.ts';
import { fromKatakana } from './sounds.ts';
import fastEngine from './tinyasr-relaxed.wasm?url';
import plainEngine from './tinyasr.wasm?url';
import { Engine, type Exports, type Speech } from './tinyasr/engine.ts';
import { isAsExpected } from './tinyasr/expected.ts';
import { GpuEncoder } from './tinyasr/gpu/encoder.ts';
import { formsOf, parseTerms, rewrite, usualBonus, type Term } from './tinyasr/terms.ts';
import { languageNumber, readModel, withoutEncoder } from './tinyasr/tzf.ts';

/** Pinned to a commit so that the models cannot change under us. */
const STORE = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/7a22af6ecb5b28aab96afb92be6b528b079a4d7d/models';
const KEPT_IN = 'speech-models';

/** A program that only runs where there are "relaxed" instructions, which make the engine almost twice as fast. */
const RELAXED = Uint8Array.of(
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253,
  128, 2, 11,
);

/** What tools/tinyasr/src/lib.rs offers for the detector. */
interface DetectorExports extends Exports {
  open_detector(file: number, bytes: number): number;
  compare(detector: number, audio: number, samples: number, pair: number, bytes: number): number;
}

interface Model {
  name: string;
  speech: Speech;
  /** Without one, everything runs on the CPU. */
  gpu?: GpuEncoder;
  /** The numbers of its languages, which the GPU needs. */
  numbers: ReadonlyMap<Language, number>;
}

let engine: Engine;
let detector: number;
const models = new Map<Language, Model>();

async function load({ packs = [], megabytes, usesGpu }: Plan): Promise<void> {
  const device = usesGpu ? await openGpu() : undefined; // first, or a download could be for nothing
  const binary = await loadOurs(WebAssembly.validate(RELAXED) ? fastEngine : plainEngine);
  engine = new Engine((await WebAssembly.instantiate(binary)).instance);

  const total = megabytes * 1e6; // roughly
  let loaded = 0;
  async function open<Opened>(name: string, read: (bytes: number, parts: AsyncIterable<Uint8Array>) => Promise<Opened>): Promise<Opened> {
    const url = `${STORE}/${name}.gz`;
    let arrived = 0;
    const news: News = (more, trouble) => {
      arrived += more;
      if (trouble) working(true);
      else reply({ type: 'progress', loaded: Math.min(loaded + arrived, total), total });
    };
    const file = await fromHuggingFace(loadOnce(url, KEPT_IN, news));
    loaded += file.length;
    try {
      const bytes = new DataView(file.buffer).getUint32(file.length - 4, true); // that is how gzip ends
      const opened = await read(bytes, unpacked(file));
      working();
      return opened;
    } catch (error) {
      await forget(url, KEPT_IN); // it may be damaged, and then the same would happen every time
      throw error;
    } finally {
      discard(file);
    }
  }

  // One after the other, because phones have little memory.
  for (const { name, languages } of packs) {
    const model = device
      ? await onGpu(device, name, languages, await open(`${name}.tzf`, async (bytes, parts) => readModel(await together(bytes, parts))))
      : { name, speech: await open(`${name}.tzf`, (bytes, parts) => engine.openParts(bytes, parts, true)), numbers: new Map() };
    for (const language of languages) models.set(language, model);
  }
  const { open_detector } = engine.exports as DetectorExports;
  detector = await open('tinylid.bin', (bytes, parts) => engine.passParts(bytes, parts, (at) => open_detector(at, bytes)));
  if (!detector) throw new Error('the file of the language detector is damaged.');
  reply({ type: 'progress', loaded: total, total });
}

async function openGpu(): Promise<GPUDevice> {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('the browser found no GPU that it can use.');
  return adapter.requestDevice();
}

async function onGpu(device: GPUDevice, name: string, languages: readonly Language[], file: ReturnType<typeof readModel>): Promise<Model> {
  // A slow device needs a while to compile the programs, but not forever.
  let left = 6;
  const timer = setInterval(() => left-- > 0 && working(), 10_000);
  try {
    const gpu = await GpuEncoder.create(device, file);
    const speech = engine.open(withoutEncoder(file), false);
    return { name, speech, gpu, numbers: new Map(languages.map((language) => [language, languageNumber(file, language)])) };
  } finally {
    clearInterval(timer);
  }
}

/** In small parts, so that there need not be a second copy of it. */
async function* unpacked(file: Uint8Array<ArrayBuffer>): AsyncGenerator<Uint8Array> {
  let begin = 0;
  const packed = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (begin < file.length) controller.enqueue(file.subarray(begin, (begin += 1e5)));
      else controller.close();
    },
  });
  const parts = packed.pipeThrough(new DecompressionStream('gzip')).getReader();
  for (;;) {
    const { value } = await parts.read();
    if (!value) return;
    yield value;
  }
}

async function together(bytes: number, parts: AsyncIterable<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const file = new Uint8Array(bytes);
  let at = 0;
  for await (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  return file;
}

/**
 * How much less likely it becomes at every step that there is nothing. Without this, the English model leaves out every
 * fifth reply in a meeting, such as "Yeah.". With more, the models write words for every cough.
 */
const EAGER: Partial<Record<Language, number>> = { en: 1.5, ru: 1 };
const USUALLY_EAGER = 0.5;

/**
 * A Japanese text that it is less sure of on average, as a log-probability, is probably made up. That was the case for
 * 32 of the 77 texts that it wrote for noises, but only for 2 of 192 sentences. The English model is less sure of real
 * words, too.
 */
const SURE_OF_JAPANESE = -0.6;

/** The models write « », also in languages that use other ones. */
const QUOTES: Partial<Record<Language, string>> = { en: '“”', de: '„“' };

/** People rarely change their language from one sentence to the next, so the other one has to be this much more likely. */
const HABIT = 1;
/** Below this, the detector is often wrong. After one second of speech, that is the case for a quarter of all clips. */
const CLEAR = 2;
/** The encoder's first steps need so many numbers, which is 0.16 s of sound. */
const SHORTEST = 16 * 80;

async function transcribe(audio: Float32Array, pair: Pair, { before, draft, ...expected }: Circumstances): Promise<Transcript> {
  const habit = before === pair[0] ? HABIT : before === pair[1] ? -HABIT : 0;
  const lead = habit + compare(audio, pair);
  const language = pair[lead > 0 ? 0 : 1];
  const { speech, gpu, numbers } = models.get(language)!;
  const { list, ordinary } = expect(language, expectedIn(language, expected));

  const features = speech.features(audio);
  const states =
    features.length < SHORTEST ? new Float32Array()
    : gpu ? (await gpu.encode(features, numbers.get(language)!)).values
    : speech.encode(language);
  const { text: written, sureness } = speech.decode(states, language, EAGER[language] ?? USUALLY_EAGER, draft);
  const quotes = QUOTES[language] ?? '«»';
  const text = cleanText(written.replace(/[«»]/g, (mark) => quotes['«»'.indexOf(mark)]!));
  const invented = language === 'ja' && sureness < SURE_OF_JAPANESE;
  const heard = language === 'ja' ? fromKatakana(text, list.map(({ written }) => written)) : text;
  return {
    text: invented ? '' : rewrite(heard, list, language, ordinary).map(({ text }) => text).join(''),
    heard: { language, clear: Math.abs(lead) > CLEAR },
  };
}

/** How much more it sounds like the first language than like the second. */
function compare(audio: Float32Array, pair: Pair): number {
  const { compare } = engine.exports as DetectorExports;
  const letters = new TextEncoder().encode(pair.join());
  return engine.pass([audio, letters], (sound, text) => compare(detector, sound!, audio.length, text!, letters.length));
}

/** What is expected in each language: the terms as somebody typed them, and which of them are also ordinary words there. */
const known = new Map<Language, { typed: string; list: Term[]; ordinary: string[] }>();

function expect(language: Language, typed: string) {
  let expected = known.get(language);
  if (expected?.typed !== typed) {
    const list = parseTerms(typed);
    const { ordinary } = models.get(language)!.speech.expect(list.flatMap(formsOf), language, usualBonus(list.length));
    expected = { typed, list, ordinary };
    known.set(language, expected);
  }
  return expected;
}

let checked = false;

/** The clip is in English, which is not always one of the languages, and there would be no other model to turn to. */
async function test(clip: Float32Array): Promise<void> {
  // Some GPU drivers compute wrong results without reporting an error.
  for (const { name, speech, gpu } of checked ? [] : new Set(models.values())) {
    if (gpu && !isAsExpected(name, (await gpu.encode(speech.features(clip), 0)).values)) throw new Error('the GPU calculates wrongly.');
  }
  checked = true;
  const [one, other] = models.keys();
  await transcribe(clip, [one!, other ?? one!], { draft: false, terms: '', names: [] });
}

serve({ load, transcribe, test });
