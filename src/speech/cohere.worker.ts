// Runs Cohere's speech model. For anyone who can run it, it makes the fewest mistakes.

import { LogitsProcessorList, env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import cpuModule from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import cpuWasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import gpuModule from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.mjs?url';
import gpuWasm from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.wasm?url';
import type { Pair } from '../../shared/languages.ts';
import { asScript, steadyFetch } from '../steady-fetch.ts';
import { cleanText } from './clean-text.ts';
import mergedEncoder from './cohere-encoder-merged.onnx?url';
import { Guard } from './guard.ts';
import type { Plan } from './plans.ts';
import { SAMPLE_RATE } from './segmenter.ts';
import { fromHuggingFace, loadOurs, reply, serve, working, type Transcript } from './serve.ts';

const REPOSITORY = 'onnx-community/cohere-transcribe-2.0-nano-ONNX';
/** Pinned to a commit so that the model cannot change under us. */
const REVISION = '772ddbc4c50b683b944afd58dc48e1bbc9040797';

let recognize: AutomaticSpeechRecognitionPipeline;

async function load({ usesGpu }: Plan): Promise<void> {
  // The library prepares sound with a small helper model that looks for a GPU even when everything else is
  // told to use the CPU. Some drivers never answer, and then nothing would happen.
  if (!usesGpu) Object.defineProperty(navigator, 'gpu', { value: undefined });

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

  if (usesGpu) await useMergedEncoder();

  recognize = await fromHuggingFace(
    pipeline('automatic-speech-recognition', REPOSITORY, {
      // The encoder is one large matrix job, so it goes to the GPU. The decoder then makes many small steps, where
      // waiting for the GPU each time costs more than the arithmetic, so it stays on WebAssembly.
      device: { encoder_model: usesGpu ? 'webgpu' : 'wasm', decoder_model_merged: 'wasm' },
      // The library loads the encoder as "encoder_model", but adds up its download as "model".
      dtype: { encoder_model: 'q4', decoder_model_merged: 'q4', model: 'q4' },
      progress_callback: (event) => {
        if (event.status === 'progress_total') reply({ type: 'progress', loaded: event.loaded, total: event.total });
      },
    }),
  );
}

/**
 * Browsers add some overhead to every step that a GPU does, and Cohere's encoder consists of 2,333 of them.
 * Ours computes exactly the same in 1,336, with the same weights. It is made by tools/merge-steps.ts.
 */
async function useMergedEncoder(): Promise<void> {
  const cache = await caches.open(env.cacheKey);
  env.useCustomCache = true;
  env.customCache = {
    match: async (url: string) =>
      url.endsWith('/onnx/encoder_model_q4.onnx')
        ? new Response(await loadOurs(mergedEncoder))
        : cache.match(url),
    put: (url: string, response: Response) => cache.put(url, response),
  };
}

/**
 * It finds out by itself which language it is, if nobody mentions one, but it does not say so. The pair is only for the
 * length of the text.
 */
async function transcribe(audio: Float32Array, pair: Pair): Promise<Transcript> {
  // Room for fast talkers, but an end to it if something goes wrong. Greek needs two to three times as many
  // tokens per second as the other languages.
  const tokensPerSecond = pair.includes('el') ? 30 : 12;
  const guard = new Guard(recognize.model.generation_config!.eos_token_id as number);
  const processors = new LogitsProcessorList(); // a new one every time, because the library adds to it
  processors.push(guard);
  const { text } = await recognize(audio, {
    max_new_tokens: Math.ceil((audio.length / SAMPLE_RATE) * tokensPerSecond) + 12,
    logits_processor: processors,
  });
  return { text: guard.invented ? '' : cleanText(text) };
}

/** Some GPU drivers compute wrong results without reporting an error. */
async function test(clip: Float32Array): Promise<void> {
  const { text } = await transcribe(clip, ['en', 'ja']);
  if (!/fellow americans/i.test(text)) throw new Error(`the self-test failed: it heard "${text}".`);
}

serve({ load, transcribe, test });
