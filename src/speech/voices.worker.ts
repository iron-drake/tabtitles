// Turns a piece of speech into a direction that says whose voice it is, see voices.ts. It has its own worker, because on a
// slow computer this takes a second for every four seconds of speech, and the voice detector cannot wait for so long.

import * as ort from 'onnxruntime-web/wasm';
import runtimeModule from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import runtimeWasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { asScript, loadFile, loadOnce } from '../steady-fetch.ts';

/** ReDimNet2-B3 by Palabra.ai. Pinned to a commit so that the model cannot change under us. */
const MODEL =
  'https://huggingface.co/lzrhahahahaha/ReDimNet2-ONNX/resolve/04f41495369d7798eb856999095c2b5f16c7ccc7/fp32/b3-vb2%2Bvox2%2Bcnc2_v0-lm.onnx';
const KEPT_IN = 'voice-model';

const loadOurs = (file: string) => loadFile(new URL(file, self.location.origin).href);

ort.env.wasm.numThreads = 1; // nobody waits for it, and the speech model needs the others
const model = Promise.all([loadOnce(MODEL, KEPT_IN, () => {}), loadOurs(runtimeModule), loadOurs(runtimeWasm)]).then(
  ([file, script, binary]) => {
    ort.env.wasm.wasmPaths = { mjs: asScript(script) };
    ort.env.wasm.wasmBinary = binary;
    // Without this, near silence can take many times as long as speech.
    return ort.InferenceSession.create(file, { extra: { session: { set_denormal_as_zero: '1' } } });
  },
);

/** One after the other, in the order in which they came. */
let turn: Promise<unknown> = model;

self.onmessage = ({ data: audio }: MessageEvent<Float32Array>) => {
  turn = turn.then(async () => {
    const { embedding } = await (await model).run({ input_values: new ort.Tensor('float32', audio, [1, audio.length]) });
    const voice = embedding!.data as Float32Array;
    const length = Math.hypot(...voice);
    self.postMessage(voice.map((value) => value / length));
  });
  turn.catch(reportError); // which reaches the page as an "error" event on this worker
};
