// Page-side handle for one speech model running in its own worker.

import type { Language, Pair } from '../../shared/languages.ts';
import type { Plan } from './plans.ts';
import { SAMPLE_RATE } from './segmenter.ts';
import type { AsrRequest, AsrResponse, Transcript } from './serve.ts';
import { Unreachable } from '../steady-fetch.ts';

/** While loading, something happens more often than this, even on a slow device. */
const LOADING_PATIENCE_MS = 30_000;

/** How far the download is, or that the connection broke off. */
export type LoadingNews = { loaded?: number; total?: number; trouble?: boolean };

export class Recognizer {
  readonly plan: Plan;
  /** Downloads and checks the model. Rejects if it cannot run, or computes wrong results, here. */
  readonly ready: Promise<void>;
  /** How long this device needs for a 3 s clip. */
  milliseconds = 0;
  #worker: Worker;
  #closed = false;
  /** Ends the request that is waiting for an answer. */
  #giveUp: (reason: Error) => void = () => {};

  constructor(plan: Plan, onNews: (news: LoadingNews) => void) {
    this.plan = plan;
    this.#worker =
      plan.id === 'tiny'
        ? new Worker(new URL('./tiny.worker.ts', import.meta.url), { type: 'module', name: 'speech-to-text' })
        : new Worker(new URL('./cohere.worker.ts', import.meta.url), { type: 'module', name: 'speech-to-text' });
    this.ready = this.#load(onNews);
  }

  async #load(onNews: (news: LoadingNews) => void): Promise<void> {
    try {
      const request: AsrRequest = { type: 'load', plan: this.plan };
      this.milliseconds = (await this.#request(request, 'ready', LOADING_PATIENCE_MS, onNews)).milliseconds;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** One at a time. If this rejects, the recognizer is unusable and a new one must be loaded. */
  async transcribe(audio: Float32Array, pair: Pair, before?: Language): Promise<Transcript> {
    const patience = 10_000 + this.milliseconds * (10 + audio.length / SAMPLE_RATE); // long clips can take longer
    return this.#request({ type: 'transcribe', audio, pair, before }, 'text', patience);
  }

  close(): void {
    this.#worker.terminate();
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
    if (this.#closed) throw new Error('the speech model was closed.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise((resolve, reject) => {
        this.#giveUp = reject;
        // A crashed GPU may never answer, and neither does a worker that has locked up.
        const wait = () => {
          clearTimeout(timer);
          timer = setTimeout(() => reject(new Error('the speech model stopped responding.')), patience);
        };
        this.#worker.onmessage = ({ data }: MessageEvent<AsrResponse>) => {
          wait();
          if (data.type === expected) resolve(data as Extract<AsrResponse, { type: T }>);
          else if (data.type === 'progress') onNews?.(data);
          else if (data.type === 'working' && data.trouble) onNews?.({ trouble: true });
          else if (data.type === 'error') reject(data.unreachable ? new Unreachable(data.message) : new Error(data.message));
        };
        this.#worker.onerror = ({ message }) => reject(new Error(message || 'the speech model could not be loaded.'));
        this.#worker.postMessage(request);
        wait();
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
