// Listens to the microphone and picks out the parts that are speech, using the Silero voice
// detector. It has its own worker because the speech model's worker cannot react to anything
// while it is transcribing, and missing the end of a sentence would delay every caption.

import * as ort from 'onnxruntime-web/wasm';
import runtimeModule from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import runtimeWasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { asScript, loadFile } from '../steady-fetch.ts';
import { FRAME, SAMPLE_RATE, Segmenter, type Cut, type SegmentEvent } from './segmenter.ts';
import modelUrl from './silero-vad-16k.onnx?url';

/** Each window must be preceded by the end of the one before. Without it the model hears nothing. */
const CONTEXT = 64;

const absolute = (url: string) => new URL(url, self.location.origin).href;

ort.env.wasm.numThreads = 1; // under 1 ms of work per 32 ms of audio
/** Tells the page that something still happens, and then that the voice detector is ready. */
export type DetectorNews = 'loading' | 'ready';
const tell = (news: DetectorNews) => self.postMessage(news);
const load = (file: string) => loadFile(absolute(file), () => tell('loading'));
// The runtime would load its files by itself, but it only tries once.
const model = Promise.all([load(modelUrl), load(runtimeModule), load(runtimeWasm)]).then(([file, script, binary]) => {
  ort.env.wasm.wasmPaths = { mjs: asScript(script) };
  ort.env.wasm.wasmBinary = binary;
  return ort.InferenceSession.create(file);
});
model.then(() => tell('ready'), reportError); // which reaches the page as an "error" event on this worker
const sampleRate = new ort.Tensor('int64', [BigInt(SAMPLE_RATE)], []);

/** The model does one thing at a time. Frames that arrive early wait their turn here, in order. */
let turn: Promise<unknown> = model;

// Every message is the line to one listening session: frames of audio come in, segment events go
// back, and the page answers when a sentence turns out to have ended at a pause. Null instead
// of a frame ends the session.
self.onmessage = ({ data: line }: MessageEvent<MessagePort>) => {
  const segmenter = new Segmenter();
  const input = new Float32Array(CONTEXT + FRAME);
  let state = new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]) as ort.Tensor;

  async function speechProbability(frame: Float32Array): Promise<number> {
    input.copyWithin(0, FRAME);
    input.set(frame, CONTEXT);
    const window = new ort.Tensor('float32', input, [1, input.length]);
    const result = await (await model).run({ input: window, state, sr: sampleRate });
    state = result.stateN!;
    return result.output!.data[0] as number;
  }

  async function hear(frame: Float32Array | null): Promise<void> {
    send(frame ? segmenter.push(frame, await speechProbability(frame)) : segmenter.flush());
  }

  function send(events: SegmentEvent[]): void {
    for (const event of events) line.postMessage(event, 'audio' in event ? [event.audio.buffer] : []);
  }

  line.onmessage = ({ data }: MessageEvent<Float32Array | Cut | null>) => {
    if (data && 'samples' in data) return send(segmenter.cut(data));
    turn = turn.then(() => hear(data));
    turn.catch(reportError);
  };
};
