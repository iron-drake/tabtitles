// What the workers of all speech models have in common. The page sends one request at a time and waits for the answer.
// After any error a worker is finished, and the page starts a new one.

import type { Language, Pair } from '../../shared/languages.ts';
import { isWrittenIn } from '../languages.ts';
import { Unreachable, loadFile } from '../steady-fetch.ts';
import type { Plan } from './plans.ts';
import selfTest from './self-test.wav?url';

export type AsrRequest =
  /** Only Cohere's model has a decoder. If the rest of it uses the GPU, the decoder can still run on the CPU. */
  | { type: 'load'; plan: Plan; decoderOnCpu: boolean }
  /** It is in one of these two languages. */
  | ({ type: 'transcribe'; audio: Float32Array; pair: Pair } & Circumstances);
/** What helps to write something down. */
export interface Circumstances {
  /** The language that they spoke last. */
  before?: Language;
  /** They are still talking, so the text will soon be replaced. Better now than perfect. */
  draft: boolean;
  /** Names and terms that they will probably use, as they have typed them. */
  terms: string;
  /** What the people who are there may be called. */
  names: readonly string[];
}
export interface Transcript {
  text: string;
  /** Which of the two languages it is. If it is not `clear`, more speech may change that. */
  heard: { language: Language; clear: boolean };
}
export type AsrResponse =
  | { type: 'progress'; loaded: number; total: number }
  /**
   * Still busy with a long step. Without a sign of life for a while, the page gives up on this worker. `trouble` means
   * that the connection broke off.
   */
  | { type: 'working'; trouble?: boolean }
  /** `milliseconds` is how long this device takes to transcribe a 3 s clip, and `pace` for each part of a word. */
  | { type: 'ready'; milliseconds: number; pace: number }
  | ({ type: 'text' } & Transcript)
  /** `unreachable` if the model could not be downloaded, so there is nothing wrong with the model or this device. */
  | { type: 'error'; message: string; unreachable?: boolean };

export interface SpeechModel {
  load(plan: Plan, decoderOnCpu: boolean): Promise<void>;
  transcribe(audio: Float32Array, pair: Pair, circumstances: Circumstances): Transcript | Promise<Transcript>;
  /** Transcribes a clip that says "And so, my fellow Americans". Throws if that goes wrong. May return the pace. */
  test(clip: Float32Array): Promise<number | void>;
}

/** What to expect in a text in this language, one per line. */
export const expectedIn = (language: Language, { terms, names }: Pick<Circumstances, 'terms' | 'names'>) =>
  [...names.filter((name) => isWrittenIn(language, name)), terms].join('\n');

export const reply = (message: AsrResponse) => self.postMessage(message);
export const working = (trouble?: boolean) => reply({ type: 'working', trouble });

/** Loads a file of this app. */
export const loadOurs = (file: string) => loadFile(new URL(file, self.location.origin).href, working);

/** By itself, "Failed to fetch" would not tell anyone that their network blocks this site. */
export async function fromHuggingFace<T>(download: Promise<T>): Promise<T> {
  return download.catch((error: Error) => {
    if (!(error instanceof Unreachable)) throw error;
    throw new Unreachable(`the speech model could not be downloaded from huggingface.co (${error.message})`);
  });
}

export function serve(model: SpeechModel): void {
  self.onmessage = async ({ data }: MessageEvent<AsrRequest>) => {
    try {
      if (data.type === 'load') reply({ type: 'ready', ...(await start(model, data.plan, data.decoderOnCpu)) });
      else reply({ type: 'text', ...(await model.transcribe(data.audio, data.pair, data)) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reply({ type: 'error', message, unreachable: error instanceof Unreachable });
    }
  };
}

async function start(model: SpeechModel, plan: Plan, decoderOnCpu: boolean): Promise<{ milliseconds: number; pace: number }> {
  const [wav] = await Promise.all([loadOurs(selfTest), model.load(plan, decoderOnCpu)]);
  const clip = Float32Array.from(new Int16Array(wav, 44), (sample) => sample / 32768);
  // The first time takes longer, because the browser still has to compile something.
  working();
  await model.test(clip);
  working();
  const startedAt = performance.now();
  const pace = (await model.test(clip)) ?? 0;
  return { milliseconds: performance.now() - startedAt, pace };
}
