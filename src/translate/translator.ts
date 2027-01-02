// Translates captions on the speaker's device: with the translator that is built into Chrome and Edge,
// and in other browsers with the models that Firefox uses for web pages.

import type { Language } from '../../shared/languages.ts';
import type { TranslationRequest, TranslationResponse } from './firefox.worker.ts';
import { withPhrases } from './phrases.ts';

export type Translate = (text: string) => Promise<string>;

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

export async function openTranslator(from: Language, to: Language, tell: (waiting: Waiting) => void): Promise<Translate> {
  const builtIn = await openBuiltIn({ sourceLanguage: from, targetLanguage: to }, tell).catch((error) => {
    console.warn("The browser's own translator does not work.", error);
  });
  if (builtIn) return withPhrases(from, to, builtIn);
  await ask({ from, to }, tell);
  return withPhrases(from, to, (text) => ask({ from, to, text }));
}

async function openBuiltIn(languages: FromTo, tell: (waiting: Waiting) => void): Promise<Translate | undefined> {
  if (!('Translator' in self)) return undefined;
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

let worker: Worker | undefined;
let requests = 0;
const answers = new Map<number, (response: TranslationResponse) => void>();

async function ask(request: Omit<TranslationRequest, 'id'>, tell?: (waiting: Waiting) => void): Promise<string> {
  if (!worker) {
    worker = new Worker(new URL('./firefox.worker.ts', import.meta.url), { type: 'module', name: 'translator' });
    worker.onmessage = ({ data }: MessageEvent<TranslationResponse>) => {
      answers.get(data.id)?.(data);
      if (!('bytes' in data)) answers.delete(data.id);
    };
    worker.onerror = ({ message }) => {
      for (const [id, answer] of answers) answer({ id, error: message || 'the connection broke off' });
      answers.clear();
      worker?.terminate();
      worker = undefined;
    };
  }
  const id = requests++;
  return new Promise((resolve, reject) => {
    answers.set(id, (response) => {
      if ('text' in response) resolve(response.text);
      else if ('error' in response) reject(new Error(response.error));
      else tell?.(response.trouble ? 'trouble' : Math.round(response.bytes / 1e6));
    });
    worker!.postMessage({ id, ...request } satisfies TranslationRequest);
  });
}
