// Page-side handle for one speech model running in its own worker.

import type { Pair } from '../../shared/languages.ts';
import type { Change } from './changes.ts';
import type { Plan } from './plans.ts';
import { SAMPLE_RATE } from './segmenter.ts';
import type { AsrRequest, AsrResponse, Circumstances, Doubt, Transcript } from './serve.ts';
import { Unreachable } from '../steady-fetch.ts';

/** While loading, something happens more often than this, even on a slow device. */
const LOADING_PATIENCE_MS = 30_000;
/** If the GPU needs longer than this for each part of a word, the CPU may be faster at that. */
const SLOW_PACE_MS = 50;

/** How far the download is, or that the connection broke off. */
export type LoadingNews = { loaded?: number; total?: number; trouble?: boolean };

export class Recognizer {
  readonly plan: Plan;
  /** Downloads and checks the model. Rejects if it cannot run, or computes wrong results, here. */
  readonly ready: Promise<void>;
  /** How long this device needs for a 3 s clip. */
  milliseconds = 0;
  #worker: Worker | undefined;
  #closed = false;
  /** The worker can only do one thing at a time. */
  #busy: Promise<unknown> = Promise.resolve();
  /** Ends the request that is waiting for an answer. */
  #giveUp: (reason: Error) => void = () => {};

  constructor(plan: Plan, onNews: (news: LoadingNews) => void) {
    this.plan = plan;
    this.ready = this.#load(onNews);
  }

  async #load(onNews: (news: LoadingNews) => void): Promise<void> {
    try {
      const choice = this.plan.id === 'nanoGpu'; // only Cohere's model can divide its work
      const known = choice ? fasterDecoder() : 'cpu';
      let pace = Infinity;
      if (known !== 'cpu') {
        try {
          pace = await this.#start('gpu', onNews);
          if (pace <= SLOW_PACE_MS || known) return;
        } catch (error) {
          if (error instanceof Unreachable || this.#closed) throw error;
          console.warn(`${this.plan.name} does not work with its decoder on the GPU.`, error);
        }
      }
      const other = await this.#start('cpu', onNews);
      if (choice && known !== 'cpu') rememberDecoder(other < pace ? 'cpu' : 'gpu'); // for the next time
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** In a new worker, because one that reported an error is finished. */
  async #start(decoder: Decoder, onNews: (news: LoadingNews) => void): Promise<number> {
    if (this.#closed) throw new Error('the speech model was closed.');
    this.#worker?.terminate();
    this.#worker =
      this.plan.packs
        ? new Worker(new URL('./tiny.worker.ts', import.meta.url), { type: 'module', name: 'speech-to-text' })
        : new Worker(new URL('./cohere.worker.ts', import.meta.url), { type: 'module', name: 'speech-to-text' });
    const request: AsrRequest = { type: 'load', plan: this.plan, decoderOnCpu: decoder === 'cpu' };
    const { milliseconds, pace } = await this.#request(request, 'ready', LOADING_PATIENCE_MS, onNews);
    this.milliseconds = milliseconds;
    return pace;
  }

  /** If this rejects, the recognizer is unusable and a new one must be loaded. */
  async transcribe(audio: Float32Array, pair: Pair, circumstances: Circumstances): Promise<Transcript> {
    return this.#ask({ type: 'transcribe', audio, pair, ...circumstances }, 'text');
  }

  /** What else somebody could have said there. The same is true if this rejects. */
  async reconsider(audio: Float32Array, pair: Pair, doubt: Doubt): Promise<Change[]> {
    return (await this.#ask({ type: 'reconsider', audio, pair, ...doubt }, 'options')).options;
  }

  /** As soon as everything before it is answered. */
  #ask<T extends AsrResponse['type']>(request: Exclude<AsrRequest, { type: 'load' }>, expected: T) {
    const patience = 10_000 + this.milliseconds * (10 + request.audio.length / SAMPLE_RATE); // long clips can take longer
    const answer = this.#busy.then(() => this.#request(request, expected, patience));
    this.#busy = answer.catch(() => {});
    return answer;
  }

  close(): void {
    this.#worker?.terminate();
    this.#closed = true;
    this.#giveUp(new Error('the speech model was closed.')); // a stopped worker never answers
  }

  /** Rejects if the worker reports an error, or nothing at all for `patience` milliseconds. */
  async #request<T extends AsrResponse['type']>(
    request: AsrRequest,
    expected: T,
    patience: number,
    onNews?: (news: LoadingNews) => void,
  ): Promise<Extract<AsrResponse, { type: T }>> {
    const worker = this.#worker;
    if (this.#closed || !worker) throw new Error('the speech model was closed.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise((resolve, reject) => {
        this.#giveUp = reject;
        // A crashed GPU may never answer, and neither does a worker that has locked up.
        const wait = () => {
          clearTimeout(timer);
          timer = setTimeout(() => reject(new Error('the speech model stopped responding.')), patience);
        };
        worker.onmessage = ({ data }: MessageEvent<AsrResponse>) => {
          wait();
          if (data.type === expected) resolve(data as Extract<AsrResponse, { type: T }>);
          else if (data.type === 'progress') onNews?.(data);
          else if (data.type === 'working' && data.trouble) onNews?.({ trouble: true });
          else if (data.type === 'error') reject(data.unreachable ? new Unreachable(data.message) : new Error(data.message));
        };
        worker.onerror = ({ message }) => reject(new Error(message || 'the speech model could not be loaded.'));
        worker.postMessage(request);
        wait();
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Where Cohere's model writes its text, word by word, while the rest of it uses the GPU. */
type Decoder = 'gpu' | 'cpu';

/** In the storage of the browser, because it takes a while to find out. An update of the browser can change it. */
const FASTER_DECODER = 'faster-decoder';

/** If this browser has compared them on this device. */
function fasterDecoder(): Decoder | undefined {
  const [decoder, ...browser] = (localStorage.getItem(FASTER_DECODER) ?? '').split(' ');
  return browser.join(' ') === navigator.userAgent ? (decoder as Decoder) : undefined;
}
const rememberDecoder = (decoder: Decoder) => localStorage.setItem(FASTER_DECODER, `${decoder} ${navigator.userAgent}`);
