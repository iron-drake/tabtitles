// How PLaMo is asked for a translation. Signs that nobody can write in a text separate the parts of it: what was said before
// with its translation, terms to use, and then the new text.

import type { Language } from '../../../shared/languages.ts';
import type { Vocabulary } from './vocabulary.ts';

/** Something in both languages: a sentence that was said before, or a name. */
export interface Said {
  from: string;
  to: string;
}
export interface Question {
  from: Language;
  to: Language;
  text: string;
  /** What was said before, the oldest first. */
  before: readonly Said[];
  /** What names and terms are called in the other language. */
  terms: readonly Said[];
}

/** By the number of their piece. */
const SIGN = { begin: 1, end: 2, part: 16, key: 17, value: 18, text: 19, term: 20, translated: 21 };
/** With one of these, it has finished its answer. */
export const ENDS: readonly number[] = [SIGN.begin, SIGN.end, SIGN.part];

/** The languages that it knows, by its names for them. */
export const LANGUAGES: Partial<Record<Language, string>> = {
  ar: 'ar', de: 'de', en: 'en', es: 'es', fr: 'fr', hi: 'hi', hu: 'hu', id: 'id', it: 'it', ja: 'ja',
  ko: 'ko', nl: 'nl', pl: 'pl', ru: 'ru', th: 'th', vi: 'vi', zh: 'zh-hans',
};

export class Prompt {
  #vocabulary: Vocabulary;
  #from: string;
  #to: string;

  constructor(vocabulary: Vocabulary, { from, to }: Pick<Question, 'from' | 'to'>) {
    this.#vocabulary = vocabulary;
    this.#from = LANGUAGES[from]!;
    this.#to = LANGUAGES[to]!;
  }

  get begin(): number[] {
    return [SIGN.begin, ...this.#part('dataset', 'translation')];
  }

  before({ from, to }: Said): number[] {
    return [...this.#part('input', from, { lang: this.#from }), ...this.#part('output', to, { lang: this.#to })];
  }

  question({ text, terms }: Pick<Question, 'text' | 'terms'>): number[] {
    const list = terms.flatMap(({ from, to }) => [SIGN.term, ...this.#vocabulary.of(from), SIGN.translated, ...this.#vocabulary.of(to)]);
    return [
      ...(list.length ? [SIGN.part, ...this.#vocabulary.of('glossary'), ...list] : []),
      ...this.#part('input', text, { lang: this.#from }),
      // People are polite to each other in a meeting, and on television.
      ...this.#part('output', '', { lang: this.#to, ...(this.#to === 'ja' && { form: 'polite' }) }),
    ];
  }

  #part(name: string, text: string, settings: Record<string, string> = {}): number[] {
    const { of } = this.#vocabulary;
    return [
      SIGN.part,
      ...of(name),
      ...Object.entries(settings).flatMap(([key, value]) => [SIGN.key, ...of(key), SIGN.value, ...of(value)]),
      SIGN.text,
      ...of(text),
    ];
  }
}
