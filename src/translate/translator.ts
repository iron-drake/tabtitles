// Translates captions on the speaker's device: with the translator that is built into Chrome and Edge, in other browsers
// with the models that Firefox uses for web pages, or with a better one that takes more memory, if somebody wants that.

import type { Language, Pair } from '../../shared/languages.ts';
import { Unreachable } from '../steady-fetch.ts';
import type { TranslationRequest, TranslationResponse } from './firefox.worker.ts';
import { withPhrases } from './phrases.ts';
import { LANGUAGES, type Said } from './plamo/prompt.ts';

/** What it helps to know besides the text. Only the better translator makes something of it. */
export interface Context {
  /** What was said before, the oldest first. */
  before: readonly Said[];
  /** What names and terms are called in the other language. */
  terms: readonly Said[];
}
export type Translate = (text: string, context?: Context) => Promise<string>;

/**
 * Why there is no translator yet: the browser first wants a click or a key press, the connection broke off, or it is
 * loading, and there are so many megabytes by now.
 */
export type Waiting = 'click' | 'trouble' | number;

interface FromTo {
  sourceLanguage: string;
  targetLanguage: string;
}
declare const Translator: {
  availability(languages: FromTo): Promise<'unavailable' | 'downloadable' | 'downloading' | 'available'>;
  create(options: FromTo & { monitor(monitor: EventTarget): void }): Promise<{ translate: Translate }>;
};

/** Some browsers have the interface of the translator but nothing behind it, and never answer. */
const ANSWER_MS = 3000;
/** While it downloads its model, it reports progress more often than this. */
const PROGRESS_MS = 30_000;

export const hasBuiltIn = () => 'Translator' in self;

/** The better one. In megabytes, it is this large. */
export const PLAMO = { name: 'PLaMo', megabytes: 548, knows: (pair: Pair) => pair.every((language) => language in LANGUAGES) };
/** What is known about it on this device. */
export const plamo = {
  /** How long it takes for a sentence, in milliseconds, once it has been loaded. */
  pace: undefined as number | undefined,
  /** Why it does not work here. */
  problem: undefined as string | undefined,
};

/** With `better`, the better one is used if it works here. */
export async function openTranslator(from: Language, to: Language, tell: (waiting: Waiting) => void, better = false): Promise<Translate> {
  if (better && !plamo.problem) {
    try {
      ({ pace: plamo.pace } = await plamoWorker.ask({ from, to }, tell));
      return withPhrases(from, to, (text, context) => askPlamo({ from, to, text, ...context }));
    } catch (error) {
      if (error instanceof Unreachable || error instanceof Closed) throw error;
      console.warn(`${PLAMO.name} does not work here.`, error);
      plamo.problem = (error as Error).message;
      plamoWorker.close(error as Error);
      tell(0);
    }
  }
  const builtIn = await openBuiltIn({ sourceLanguage: from, targetLanguage: to }, tell).catch((error) => {
    console.warn("The browser's own translator does not work.", error);
  });
  if (builtIn) return withPhrases(from, to, builtIn);
  await firefoxWorker.ask({ from, to }, tell);
  return withPhrases(from, to, async (text) => (await firefoxWorker.ask({ from, to, text })).text);
}

/** It loses the GPU, for example, when a computer sleeps. That is no problem, unless it happens again right away. */
async function askPlamo(request: Omit<TranslationRequest, 'id'>): Promise<string> {
  try {
    return (await plamoWorker.ask(request)).text;
  } catch (error) {
    if (!(error instanceof Closed) && error !== lastStop.error) {
      if (performance.now() - lastStop.at < SOON_MS) plamo.problem = (error as Error).message;
      lastStop = { error: error as Error, at: performance.now() };
      plamoWorker.close(error as Error); // the next request starts a new one
    }
    throw error;
  }
}
let lastStop: { error?: Error; at: number } = { at: -Infinity };
const SOON_MS = 60_000;

/** Gives back the memory of the translators. */
export function closeTranslators(): void {
  plamoWorker.close();
  firefoxWorker.close();
  plamo.pace = undefined;
}

async function openBuiltIn(languages: FromTo, tell: (waiting: Waiting) => void): Promise<Translate | undefined> {
  if (!hasBuiltIn()) return undefined;
  const availability = await withPatience(ANSWER_MS, () => Translator.availability(languages));
  if (availability === 'unavailable') return undefined;
  for (;;) {
    try {
      const translator = await withPatience(PROGRESS_MS, (alive) =>
        Translator.create({ ...languages, monitor: (monitor) => monitor.addEventListener('downloadprogress', alive) }),
      );
      return (text) => translator.translate(text);
    } catch (error) {
      if ((error as Error).name !== 'NotAllowedError') throw error;
    }
    // The first time, it takes one for every direction, and joining the room was only one.
    tell('click');
    const heard = new AbortController();
    await new Promise((resolve) => {
      for (const kind of ['click', 'keydown']) addEventListener(kind, resolve, { capture: true, signal: heard.signal });
    });
    heard.abort();
    tell(0);
  }
}

/** Gives up when there is neither a result nor a sign of life for so many milliseconds. */
function withPatience<T>(ms: number, start: (alive: () => void) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => reject(new Error('it does not answer.')), ms);
    };
    alive();
    start(alive).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

type Answer = Extract<TranslationResponse, { text: string }>;
interface Open {
  answer(response: TranslationResponse): void;
  reject(reason: Error): void;
}

/** Nobody needs the answer any more. */
class Closed extends Error {
  override name = 'Closed';
}

/** A translator in a worker, which is started as soon as somebody needs it. */
class TranslationWorker {
  #start: () => Worker;
  /** A crashed GPU may never answer. */
  #patience: number;
  #worker: Worker | undefined;
  #requests = 0;
  #open = new Map<number, Open>();

  constructor(start: () => Worker, patience = Infinity) {
    this.#start = start;
    this.#patience = patience;
  }

  ask(request: Omit<TranslationRequest, 'id'>, tell?: (waiting: Waiting) => void): Promise<Answer> {
    const worker = (this.#worker ??= this.#begin());
    const id = this.#requests++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      clearTimeout(timer);
      if (this.#patience < Infinity) timer = setTimeout(() => this.close(new Error('it does not answer.')), this.#patience);
    };
    const answer = new Promise<Answer>((resolve, reject) => {
      this.#open.set(id, {
        reject,
        answer(response) {
          if ('text' in response) resolve(response);
          else if ('error' in response) reject(response.unreachable ? new Unreachable(response.error) : new Error(response.error));
          else {
            wait();
            tell?.(response.trouble ? 'trouble' : Math.round(response.bytes / 1e6));
          }
        },
      });
    });
    wait();
    worker.postMessage({ id, ...request } satisfies TranslationRequest);
    return answer.finally(() => {
      clearTimeout(timer);
      this.#open.delete(id);
    });
  }

  #begin(): Worker {
    const worker = this.#start();
    worker.onmessage = ({ data }: MessageEvent<TranslationResponse>) => this.#open.get(data.id)?.answer(data);
    worker.onerror = ({ message }) => this.close(new Error(message || 'the connection broke off'));
    return worker;
  }

  /** Gives its memory back. The next request starts a new one. */
  close(reason: Error = new Closed('the translator was closed.')): void {
    this.#worker?.terminate();
    this.#worker = undefined;
    for (const { reject } of this.#open.values()) reject(reason);
  }
}

const firefoxWorker = new TranslationWorker(
  () => new Worker(new URL('./firefox.worker.ts', import.meta.url), { type: 'module', name: 'translator' }),
);
const plamoWorker = new TranslationWorker(
  () => new Worker(new URL('./plamo.worker.ts', import.meta.url), { type: 'module', name: 'translator' }),
  60_000,
);
