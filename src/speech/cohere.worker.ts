// Runs Cohere's speech model. For anyone who can run it, it makes the fewest mistakes.

import {
  LogitsProcessorList, Tensor, env, pipeline,
  type AutomaticSpeechRecognitionPipeline, type CohereAsrV2Processor, type DynamicCache,
} from '@huggingface/transformers';
import cpuModule from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import cpuWasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import gpuModule from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.mjs?url';
import gpuWasm from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.wasm?url';
import type { Language, Pair } from '../../shared/languages.ts';
import { canTellApart, languageOf } from '../languages.ts';
import { asScript, steadyFetch } from '../steady-fetch.ts';
import type { Change } from './changes.ts';
import { cleanText, wordCount } from './clean-text.ts';
import { CohereReader } from './cohere-reader.ts';
import largeDecoderGpu from './cohere/large-decoder-gpu.onnx?url';
import largeEncoderGpu from './cohere/large-encoder-gpu.onnx?url';
import smallDecoderCpu from './cohere/small-decoder-cpu.onnx?url';
import smallDecoderGpu from './cohere/small-decoder-gpu.onnx?url';
import smallEncoder from './cohere/small-encoder.onnx?url';
import { findDoubts, otherWords } from './doubts.ts';
import { keepFirefoxLooking } from './firefox-gpu.ts';
import { Guard } from './guard.ts';
import { LargeFiles, type LargeFile } from './pieces.ts';
import type { Plan } from './plans.ts';
import { lookAgain } from './second-look.ts';
import { SAMPLE_RATE } from './segmenter.ts';
import { expectedIn, fromHuggingFace, loadOurs, reply, serve, working, type Circumstances, type Doubt, type Transcript } from './serve.ts';
import { fromKatakana } from './sounds.ts';
import { formsOf, parseTerms, rewrite } from './tinyasr/terms.ts';

const REPOSITORY = 'onnx-community/cohere-transcribe-2.0-nano-ONNX';
/** Pinned to a commit so that the model cannot change under us. */
const REVISION = '772ddbc4c50b683b944afd58dc48e1bbc9040797';
const LARGE = `https://huggingface.co/${REPOSITORY}/resolve/${REVISION}/onnx`;
const SMALL = 'https://huggingface.co/XiaoYunKSJ/cohere-transcribe-2.0-nano-ONNX-263MB/resolve/70a976384e2166ff571e1e513871b219f68cc6d5/onnx';

/** The same model, with its numbers rounded more or less. */
interface Version {
  /** The numbers that it learned. */
  weights: { encoder: LargeFile; decoder: LargeFile };
  /**
   * What to compute with them. Browsers add some overhead to every step that a GPU does, and Cohere's encoder consists of
   * 2,333 of them. Ours computes exactly the same in 1,336. Made by tools/merge-steps.ts. Without one, there is one next
   * to the weights.
   */
  plans: { encoder: PerProcessor; decoder: PerProcessor };
}
type PerProcessor = { gpu: string; cpu?: string };

/** The second one is only used if the first one cannot be downloaded, because its repository belongs to a private person. */
const VERSIONS: Version[] = [
  {
    weights: {
      encoder: { url: `${SMALL}/encoder_model_q4f16.onnx_data`, bytes: 212_671_066 },
      decoder: { url: `${SMALL}/decoder_model_merged_q4f16.onnx_data`, bytes: 48_234_496 },
    },
    plans: {
      encoder: { gpu: smallEncoder, cpu: smallEncoder },
      decoder: { gpu: smallDecoderGpu, cpu: smallDecoderCpu },
    },
  },
  {
    weights: {
      encoder: { url: `${LARGE}/encoder_model_q4.onnx_data`, bytes: 423_022_036 },
      decoder: { url: `${LARGE}/decoder_model_merged_q4.onnx_data`, bytes: 119_590_912 },
    },
    plans: { encoder: { gpu: largeEncoderGpu }, decoder: { gpu: largeDecoderGpu } },
  },
];
const KEPT_IN = 'cohere-model';

let recognize: AutomaticSpeechRecognitionPipeline;

async function load({ usesGpu }: Plan, decoderOnCpu: boolean): Promise<void> {
  // The library prepares sound with a small helper model that looks for a GPU even when everything else is
  // told to use the CPU. Some drivers never answer, and then nothing would happen.
  if (!usesGpu) Object.defineProperty(navigator, 'gpu', { value: undefined });
  else if (navigator.userAgent.includes('Firefox/')) keepFirefoxLooking();

  env.fetch = (url, init) => steadyFetch(url, init, working);

  // Serve the runtime ourselves instead of running code from a CDN. It would load its files by itself, but only when
  // the model is there, and it only tries once.
  env.useWasmCache = false;
  const [mjs, wasm] = usesGpu ? [gpuModule, gpuWasm] : [cpuModule, cpuWasm];
  const [script, binary] = await Promise.all([loadOurs(mjs), loadOurs(wasm)]);
  env.backends.onnx.wasm!.wasmPaths = { mjs: asScript(script) };
  env.backends.onnx.wasm!.wasmBinary = binary;

  // The pipeline has an option for this, but ignores it when it looks up which files there are. It would
  // then ask huggingface.co about the newest version every time, and fail offline with a cached model.
  env.remotePathTemplate = `{model}/resolve/${REVISION}/`;

  const processors = { encoder: usesGpu ? 'gpu' : 'cpu', decoder: usesGpu && !decoderOnCpu ? 'gpu' : 'cpu' } as const;
  decoder = processors.decoder;
  await useOurFiles(processors);

  const device = { gpu: 'webgpu', cpu: 'wasm' } as const;
  recognize = await fromHuggingFace(
    pipeline('automatic-speech-recognition', REPOSITORY, {
      device: { encoder_model: device[processors.encoder], decoder_model_merged: device[processors.decoder] },
      // The library loads the encoder as "encoder_model", but adds up its download as "model".
      dtype: { encoder_model: 'q4', decoder_model_merged: 'q4', model: 'q4' },
      // Without this, the library collects all parts of a file before it puts them together, and has it twice for a moment.
      progress_callback: () => working(),
    }),
  );
}

/** Whenever the library asks for the weights or a plan of the model, it gets those of the version that could be downloaded. */
async function useOurFiles(processors: Record<'encoder' | 'decoder', 'gpu' | 'cpu'>): Promise<void> {
  // Without space to keep them, or in a private window, the files are downloaded again the next time.
  const store = await caches.open(KEPT_IN).catch(() => undefined);
  const files = new LargeFiles(store, (loaded, total, trouble) =>
    trouble ? working(true) : reply({ type: 'progress', loaded, total }),
  );
  const { weights, plans } =
    VERSIONS[await fromHuggingFace(files.keepFirst(VERSIONS.map(({ weights }) => Object.values(weights))))]!;

  const cache = await caches.open(env.cacheKey).catch(() => undefined);
  await forgetWholeFiles(cache);
  env.useCustomCache = true;
  env.customCache = {
    async match(url: string) {
      const [, name, end] = /\/onnx\/(encoder|decoder)_\w+(\.onnx|\.onnx_data)$/.exec(url) ?? [];
      const part = name as 'encoder' | 'decoder' | undefined;
      if (part && end === '.onnx_data') return files.open(weights[part]);
      const plan = part && plans[part][processors[part]];
      if (!plan) return cache?.match(url);
      const file = await loadOurs(plan);
      return new Response(file, { headers: { 'Content-Length': String(file.byteLength) } });
    },
    put: async (url: string, response: Response) => cache?.put(url, response),
  };
}

/** From the first versions of this app, which kept the model in one piece. */
async function forgetWholeFiles(cache: Cache | undefined): Promise<void> {
  for (const request of (await cache?.keys()) ?? []) if (request.url.endsWith('.onnx_data')) await cache!.delete(request);
}

/** How many places in a text to look at again for the terms. Drafts will soon be replaced, and for a CPU this is a lot of work. */
const GUESSES = { draft: { gpu: 4, cpu: 0 }, final: { gpu: 10, cpu: 6 } };
/** What runs the part of the model that writes. */
let decoder: 'gpu' | 'cpu';

/** People rarely change their language from one sentence to the next, so the other one has to be this much more likely. */
const HABIT = 2;
/** Below this, more speech may still show that it is the other one. */
const CLEAR = 3;

async function transcribe(audio: Float32Array, pair: Pair, { before, draft, ...expected }: Circumstances): Promise<Transcript> {
  const { transcript: { text, heard }, reader } = await write(audio, pair, { before, draft });
  try {
    const list = parseTerms(expectedIn(heard.language, expected));
    const guesses = draft ? GUESSES.draft[decoder] : GUESSES.final[decoder];
    const better = await lookAgain(text, list, heard.language, reader, guesses);
    const spelled = heard.language === 'ja' ? fromKatakana(better, list.map(({ written }) => written)) : better;
    // The model is good with capitals, so if it writes "will" and not "Will", that is what it means.
    const parts = rewrite(spelled, list, heard.language, list.flatMap(formsOf));
    const doubts = draft ? undefined : await findDoubts(parts, heard.language, reader);
    return { text: parts.map(({ text }) => text).join(''), heard, doubts };
  } finally {
    reader.dispose();
  }
}

async function reconsider(audio: Float32Array, pair: Pair, { text, language, from, to }: Doubt): Promise<Change[]> {
  // One token is enough to get ready for reading. What it would write is known.
  const { reader } = await writeAs('clean', await hear(audio), pair, language, 1);
  try {
    return await otherWords(text, { from, to }, language, reader);
  } finally {
    reader.dispose();
  }
}

interface Written {
  /** Without a text that is probably made up. */
  transcript: Transcript;
  /** Whether it wrote nothing at all. */
  isEmpty: boolean;
  pace: number;
  /** Can tell how likely the model finds other texts for the same sound. */
  reader: CohereReader;
}
interface Sound {
  input_features: Tensor;
  /** What the encoder makes of it. */
  encoder_outputs: Tensor;
  seconds: number;
}

async function hear(audio: Float32Array): Promise<Sound> {
  const { input_features } = await recognize.processor(audio);
  const encoder_outputs = await CohereReader.listen(recognize.model, input_features);
  return { input_features, encoder_outputs, seconds: audio.length / SAMPLE_RATE };
}

/** Writes down what it hears. */
async function write(audio: Float32Array, pair: Pair, { before, draft }: Pick<Circumstances, 'before' | 'draft'>): Promise<Written> {
  const sound = await hear(audio);
  const clean = await writeAs('clean', sound, pair, before);
  if (draft || !clean.isEmpty) return clean;
  // It is right to leave out "Um.", but "I guess." can be a whole answer.
  const everything = await writeAs('verbatim', sound, pair, before);
  const { text, heard } = everything.transcript;
  const [used, other] = wordCount(text, heard.language) > 1 ? [everything, clean] : [clean, everything];
  other.reader.dispose(false);
  return used;
}

/** "clean" leaves out "uh", words said twice and broken-off ones. `most`: so many tokens, if not the whole text. */
async function writeAs(mode: 'clean' | 'verbatim', { seconds, ...sound }: Sound, pair: Pair, before?: Language, most?: number): Promise<Written> {
  const { model, tokenizer, processor } = recognize;
  const endOfText = model.generation_config!.eos_token_id as number;
  // The model can name the language before it writes the text. In 116 sentences in 9 languages with the same letters, it
  // never took one for another. For a short "Yeah." it can be wrong, but not its text. So where the letters show it, they do.
  const isNamed = !canTellApart(pair);
  const languages = pair.map((language) => tokenizer.convert_tokens_to_ids(`<|${language}|>`)) as [number, number];
  const habit = before === pair[0] ? HABIT : before === pair[1] ? -HABIT : 0;
  const guard = isNamed ? new Guard(endOfText, languages, habit) : new Guard(endOfText);
  const processors = new LogitsProcessorList(); // a new one every time, because the library adds to it
  processors.push(guard);
  // Usually it ends with "some language". Without that, the language is the first thing that the model writes.
  const prompt = (processor as CohereAsrV2Processor).get_decoder_prompt_ids(null, mode).slice(0, isNamed ? -1 : undefined);
  // Room for fast talkers, but an end to it if something goes wrong. Greek needs two to three times as many
  // tokens per second as the other languages.
  const tokensPerSecond = pair.includes('el') ? 30 : 12;
  const { sequences, past_key_values } = (await model.generate({
    ...sound,
    decoder_input_ids: new Tensor('int64', prompt.map(BigInt), [1, prompt.length]),
    max_new_tokens: most ?? Math.ceil(seconds * tokensPerSecond) + 13,
    logits_processor: processors,
    return_dict_in_generate: true,
  })) as { sequences: Tensor; past_key_values: DynamicCache };
  const written = (sequences.tolist() as bigint[][])[0]!;
  const text = tokenizer.decode(written, { skip_special_tokens: true }).trim();
  const spoken = prompt.length + (isNamed ? 1 : 0);
  const reader = new CohereReader(recognize, sound.encoder_outputs, written, spoken, past_key_values, guard.scores);
  const heard = isNamed
    ? { language: pair[guard.lead < 0 ? 1 : 0], clear: Math.abs(guard.lead) > CLEAR }
    : { language: languageOf(text, pair), clear: true };
  return { transcript: { text: guard.invented ? '' : cleanText(text), heard }, isEmpty: !text, pace: guard.pace, reader };
}

/** Some GPU drivers compute wrong results without reporting an error. */
async function test(clip: Float32Array): Promise<number> {
  const { transcript: { text }, pace, reader } = await write(clip, ['en', 'ja'], { draft: false });
  reader.dispose();
  if (!/fellow americans/i.test(text)) throw new Error(`the self-test failed: it heard "${text}".`);
  return pace;
}

serve({ load, transcribe, reconsider, test });
