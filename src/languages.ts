// What the page needs to know about the languages.

import type { Language, Pair } from '../shared/languages.ts';

/** Letters that only one of our languages, or a few related ones, are written with. */
const SCRIPTS: Partial<Record<Language, RegExp>> = {
  ar: /\p{Script=Arabic}/u,
  el: /\p{Script=Greek}/u,
  hi: /\p{Script=Devanagari}/u,
  ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
  ko: /\p{Script=Hangul}/u,
  ru: /\p{Script=Cyrillic}/u,
  th: /\p{Script=Thai}/u,
  uk: /\p{Script=Cyrillic}/u,
  zh: /\p{Script=Han}/u,
};

/** Whether a text in one of two languages shows which one it is. */
export function canTellApart(pair: Pair): boolean {
  const [one, other] = pair.map((language) => SCRIPTS[language === 'zh' ? 'ja' : language]?.source); // both use Chinese characters
  return one !== other;
}

/** Which of these languages a text is in. Japanese often contains English words, but not the other way round. */
export function languageOf(text: string, pair: Pair): Language {
  return pair.find((l) => SCRIPTS[l]?.test(text)) ?? pair.find((l) => !SCRIPTS[l]) ?? pair[0];
}

/**
 * Whether somebody's name can be expected in a text in this language. It has to be written in its letters: in Japanese, ビル is
 * more often a building than somebody called Bill.
 */
export const isWrittenIn = (language: Language, name: string) => (SCRIPTS[language] ?? /\p{Script=Latin}/u).test(name);

/** The language's name in that language, such as "Deutsch" or "日本語". */
export function languageName(language: Language): string {
  const name = new Intl.DisplayNames([language], { type: 'language' }).of(language) ?? language;
  return name.charAt(0).toLocaleUpperCase(language) + name.slice(1);
}

/** The one of these that comes first in the browser's settings. */
export function preferredLanguage(pair: Pair): Language {
  const codes = navigator.languages.map((tag) => tag.split('-')[0]!.replace(/^n[bn]$/, 'no') as Language);
  return codes.find((code) => pair.includes(code)) ?? pair[0];
}
