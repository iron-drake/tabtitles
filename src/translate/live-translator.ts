// Translates the captions of this speaker while they grow. Translators stay open for the next time.

import type { Language, Pair } from '../../shared/languages.ts';
import type { OwnCaption } from '../../shared/protocol.ts';
import { languageName } from '../languages.ts';
import { wordCount } from '../speech/clean-text.ts';
import type { Context, Translate, Waiting } from './translator.ts';

/** The beginning of a sentence needs this many words to make any sense in the other language. */
const WORTH_TRANSLATING = 4;
/** A translator that could not be loaded gets another chance after this time, as soon as somebody speaks. */
const AGAIN_MS = 10_000;
/** So many finished captions are translated later, if the translator was not ready when they were spoken. */
const MAX_LATE = 100;

type Open = (from: Language, to: Language, tell: (waiting: Waiting) => void) => Promise<Translate>;

interface Direction {
  ready: Promise<Translate>;
  /** Until it is ready. */
  waiting: Waiting | undefined;
  failed?: { at: number; why: string };
  /** Finished captions that it could not translate. */
  late: OwnCaption[];
}

export class LiveTranslator {
  #open: Open;
  #publish: (caption: OwnCaption) => void;
  #messageChanged: () => void;
  /** What a translator should know about a caption. */
  #contextOf: (caption: OwnCaption) => Context;
  #againMs: number;
  /** By the two languages, such as "en-ja". */
  #directions = new Map<string, Direction>();
  /** The newest text of the captions that are still growing or being translated. */
  #newest = new Map<string, OwnCaption>();
  /** Captions of which a version is being translated right now. */
  #busy = new Set<string>();

  constructor(
    open: Open,
    publish: (caption: OwnCaption) => void,
    messageChanged: () => void,
    contextOf: (caption: OwnCaption) => Context,
    againMs = AGAIN_MS,
  ) {
    this.#open = open;
    this.#publish = publish;
    this.#messageChanged = messageChanged;
    this.#contextOf = contextOf;
    this.#againMs = againMs;
  }

  /** Opens both directions, beginning with the one from the first language. Tries again at once what has failed before. */
  prepare(pair: Pair): void {
    for (const language of pair) this.#direction(language, pair, 0);
  }

  /** What to tell people while these languages are not translated yet. `megabytes` if it is one download for both. */
  message(pair: Pair, megabytes?: number): string {
    const waiting = pair.flatMap((language) => {
      const direction = this.#directions.get(keyFor(language, pair));
      return direction && direction.waiting !== undefined ? [{ language, ...direction }] : [];
    });
    if (!waiting.length) return '';
    const failed = waiting.find((direction) => direction.failed)?.failed;
    if (failed) return `The translator could not be loaded (${failed.why}). It will try again when you speak.`;
    const click = waiting.find((direction) => direction.waiting === 'click');
    if (click) return `Click or press a key to also translate from ${languageName(click.language)}.`;
    if (waiting.some((direction) => direction.waiting === 'trouble')) return 'The connection broke off. Trying again to load the translator…';
    const loaded = waiting.reduce((sum, direction) => sum + Number(direction.waiting), 0);
    const total = megabytes ?? waiting.length * translatorSize(pair);
    return loaded ? `Loading the translator: ${Math.min(loaded, total)} of about ${total} MB` : 'Loading the translator…';
  }

  /** Call with every new version of a caption. Its translations are published with the newest text. */
  add(caption: OwnCaption, pair: Pair): void {
    this.#newest.set(caption.id, caption);
    if (!caption.text) this.#newest.delete(caption.id); // it was nothing after all
    else if (caption.final || wordCount(caption.text, caption.lang) >= WORTH_TRANSLATING) void this.#translate(caption, pair);
  }

  /** What is still being translated is not wanted any more. */
  forget(): void {
    this.#newest.clear();
    for (const direction of this.#directions.values()) direction.late = [];
  }

  /** The translators are opened anew the next time, because there are others now. */
  startOver(): void {
    this.forget();
    this.#directions.clear();
  }

  /**
   * Words that come later can change the whole sentence, so every version is translated from the start. While a slow
   * translator is busy with one of them, only the newest waits for it.
   */
  async #translate(caption: OwnCaption, pair: Pair): Promise<void> {
    const from = caption.lang as Language;
    for (let attempt = 1; attempt <= 2 && this.#newest.get(caption.id) === caption; attempt++) {
      const direction = this.#direction(from, pair);
      const translate = await direction.ready.catch(() => undefined); // has been reported already
      if (this.#newest.get(caption.id) !== caption || this.#busy.has(caption.id)) return;
      if (!translate) {
        if (caption.final) this.#directions.get(keyFor(from, pair))!.late.push(caption);
        return;
      }
      this.#busy.add(caption.id);
      const translation = await translate(caption.text, this.#contextOf(caption)).catch((error) => {
        // Chrome restarts its translator when another website installs a language. The old one is dead then.
        console.warn('A caption could not be translated.', error);
        if (this.#directions.get(keyFor(from, pair)) === direction) this.#directions.delete(keyFor(from, pair));
      });
      this.#busy.delete(caption.id);
      const now = this.#newest.get(caption.id);
      const isGood = translation !== undefined && now?.lang === caption.lang && (now === caption || !now.final);
      if (isGood) this.#publish({ ...now, translation });
      if (now && now !== caption) return this.add(now, pair);
      if (translation !== undefined) break;
    }
    if (caption.final && this.#newest.get(caption.id) === caption) this.#newest.delete(caption.id);
  }

  /** Opens a translator if there is none, or if the last attempt failed at least so long ago. */
  #direction(from: Language, pair: Pair, againMs = this.#againMs): Direction {
    const key = keyFor(from, pair);
    const existing = this.#directions.get(key);
    if (existing && !(existing.failed && performance.now() - existing.failed.at >= againMs)) return existing;

    const tell = (waiting: Waiting | undefined) => {
      direction.waiting = waiting;
      this.#messageChanged();
    };
    const late = existing?.late.slice(-MAX_LATE) ?? [];
    const direction: Direction = { ready: this.#open(from, otherThan(from, pair), tell), waiting: 0, late: [] };
    this.#directions.set(key, direction);
    this.#messageChanged();
    direction.ready.then(
      () => tell(undefined),
      (error: Error) => {
        console.warn(`Translating ${key} does not work.`, error);
        direction.failed = { at: performance.now(), why: error.message };
        this.#messageChanged();
      },
    );
    for (const caption of late) void this.#translate(caption, pair);
    return direction;
  }
}

const otherThan = (language: Language, [one, other]: Pair) => (language === one ? other : one);
const keyFor = (from: Language, pair: Pair) => `${from}-${otherThan(from, pair)}`;

/** In megabytes, of Firefox's models for one of these languages. Without English, they take two steps. */
export const translatorSize = (pair: Pair) => (pair.includes('en') ? 50 : 100);
