// Runs TinyASR by Telegram: small models for a few languages each, and a detector that hears which language it is. Even
// a phone is fast enough for them, without its GPU. The engine is made by tools/tinyasr.

import type { Language, Pair } from '../../shared/languages.ts';
import { discard, forget, loadOnce, type News } from '../steady-fetch.ts';
import { cleanText } from './clean-text.ts';
import type { Plan } from './plans.ts';
import { fromHuggingFace, loadOurs, reply, serve, working, type Transcript } from './serve.ts';
import fastEngine from './tinyasr-relaxed.wasm?url';
import plainEngine from './tinyasr.wasm?url';

/** Pinned to a commit so that the models cannot change under us. */
const STORE = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/7a22af6ecb5b28aab96afb92be6b528b079a4d7d/models';
const KEPT_IN = 'speech-models';

/** A program that only runs where there are "relaxed" instructions, which make the engine almost twice as fast. */
const RELAXED = Uint8Array.of(
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253,
  128, 2, 11,
);

/** What tools/tinyasr/src/lib.rs offers. Everything that is not a number is an address in its memory. */
interface Engine {
  memory: WebAssembly.Memory;
  reserve(bytes: number): number;
  release(address: number, bytes: number): void;
  open_recognizer(file: number, bytes: number): number;
  transcribe(recognizer: number, audio: number, samples: number, language: number, bytes: number, eager: number): number;
  text_address(recognizer: number): number;
  text_bytes(recognizer: number): number;
  open_detector(file: number, bytes: number): number;
  compare(detector: number, audio: number, samples: number, pair: number, bytes: number): number;
}

let engine: Engine;
let detector: number;
const recognizers = new Map<Language, number>();

async function load({ packs = [], megabytes }: Plan): Promise<void> {
  const binary = await loadOurs(WebAssembly.validate(RELAXED) ? fastEngine : plainEngine);
  engine = (await WebAssembly.instantiate(binary)).instance.exports as unknown as Engine;

  const total = megabytes * 1e6; // roughly
  let loaded = 0;
  async function open(name: string, read: (file: number, bytes: number) => number): Promise<number> {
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
      return await unpack(file, read);
    } catch (error) {
      await forget(url, KEPT_IN); // it may be damaged, and then the same would happen every time
      throw error;
    } finally {
      discard(file);
    }
  }

  // One after the other, because phones have little memory.
  for (const { name, languages } of packs) {
    const recognizer = await open(`${name}.tzf`, engine.open_recognizer);
    for (const language of languages) recognizers.set(language, recognizer);
  }
  detector = await open('tinylid.bin', engine.open_detector);
  reply({ type: 'progress', loaded: total, total });
}

/** Straight into the memory of the engine, which then reads the model from there. */
async function unpack(file: Uint8Array<ArrayBuffer>, read: (file: number, bytes: number) => number): Promise<number> {
  const bytes = new DataView(file.buffer).getUint32(file.length - 4, true); // that is how gzip ends
  const address = engine.reserve(bytes);
  if (!address) throw new Error('there is not enough memory for it.');
  // In small parts, so that there is never a second copy of it.
  let begin = 0;
  const packed = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (begin < file.length) controller.enqueue(file.subarray(begin, (begin += 1e5)));
      else controller.close();
    },
  });
  const parts = packed.pipeThrough(new DecompressionStream('gzip')).getReader();
  for (let end = 0; ; ) {
    const { value } = await parts.read();
    if (!value) break;
    new Uint8Array(engine.memory.buffer, address, bytes).set(value, end);
    end += value.length;
  }
  const model = read(address, bytes);
  engine.release(address, bytes);
  if (!model) throw new Error('its file is damaged.');
  working();
  return model;
}

/**
 * How much less likely it becomes at every step that there is nothing. Without this, the English model leaves out every
 * fifth reply in a meeting, such as "Yeah.". With more, the models write words for every cough.
 */
const EAGER: Partial<Record<Language, number>> = { en: 1.5, ru: 1 };
const USUALLY_EAGER = 0.5;

/**
 * A Japanese text that it is less sure of on average, as a log-probability, is probably made up. That was the case for
 * a third of the texts that it wrote for noises, but only for 3 of 192 sentences. The English model is less sure of real
 * words, too.
 */
const SURE_OF_JAPANESE = -1.2;

/** The models write « », also in languages that use other ones. */
const QUOTES: Partial<Record<Language, string>> = { en: '“”', de: '„“' };

/** People rarely change their language from one sentence to the next, so the other one has to be this much more likely. */
const HABIT = 1;
/** Below this, the detector is often wrong. After one second of speech, that is the case for a quarter of all clips. */
const CLEAR = 2;

function transcribe(audio: Float32Array, pair: Pair, before?: Language): Transcript {
  const habit = before === pair[0] ? HABIT : before === pair[1] ? -HABIT : 0;
  const lead = habit + pass(audio, pair.join(), (...where) => engine.compare(detector, ...where));
  const language = pair[lead > 0 ? 0 : 1];
  const recognizer = recognizers.get(language)!;
  const eager = EAGER[language] ?? USUALLY_EAGER;
  const sureness = pass(audio, language, (...where) => engine.transcribe(recognizer, ...where, eager));
  const written = new Uint8Array(engine.memory.buffer, engine.text_address(recognizer), engine.text_bytes(recognizer));
  const quotes = QUOTES[language] ?? '«»';
  const text = new TextDecoder().decode(written).replace(/[«»]/g, (mark) => quotes['«»'.indexOf(mark)]!);
  const invented = language === 'ja' && sureness < SURE_OF_JAPANESE;
  return { text: invented ? '' : cleanText(text), heard: { language, clear: Math.abs(lead) > CLEAR } };
}

/** Lets the engine use sound and a short text, as an address and a size each. */
function pass<Result>(audio: Float32Array, text: string, use: (...where: [number, number, number, number]) => Result): Result {
  const letters = new TextEncoder().encode(text);
  const bytes = audio.byteLength + letters.length;
  const address = engine.reserve(bytes);
  new Float32Array(engine.memory.buffer, address, audio.length).set(audio);
  new Uint8Array(engine.memory.buffer, address + audio.byteLength, letters.length).set(letters);
  const result = use(address, audio.length, address + audio.byteLength, letters.length);
  engine.release(address, bytes);
  return result;
}

/** The clip is in English, which is not always one of the languages, and there would be no other model to turn to. */
function test(clip: Float32Array): void {
  const [one, other] = recognizers.keys();
  transcribe(clip, [one!, other ?? one!]);
}

serve({ load, transcribe, test });
