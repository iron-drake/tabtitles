// The names and terms to expect in a room, as people type them: one per line. Several can edit the same list at once.

import type { Language } from '../shared/languages.ts';
import { LIMITS, NOBODY, clean, isSound } from '../shared/protocol.ts';

/**
 * Names consist of letters and digits in any script, and of a few other signs, as in "C++", "AT&T", "Node.js" or
 * "O'Brien". Everything else goes. Anyone in a room can change its list, and it has an effect in the browsers of the
 * others: with "=" they could swap words there, and to a speech model, "<|en|>" is not a text but a command. Others are
 * invisible, or turn the direction of a text around. (U+200C and U+200D belong between letters, for example in Persian.)
 */
const STRANGE = /[^\p{L}\p{M}\p{N}\u200c\u200d\n\t| .,;&'’+#/:!?@_%・·–-]|(?<![\p{L}\p{M}])[\u200c\u200d]|[\u200c\u200d](?![\p{L}\p{M}])/gu;
/** People also separate them like this, or copy them from a table. But "10,000 Maniacs" and "TL;DR" are one name each. */
const BETWEEN = /[\n\t|]|,(?!\d)|(?<!\d),|;(?=\s|$)/;
/** A dash or dot in front of an item goes, but ".NET" and "@types" are names. */
const BEFORE = /^[^\p{L}\p{N}]*?(?=[.@#]?[\p{L}\p{N}])/u;
const AFTER = /[ ,;:/&_@\u200c\u200d–-]+$/;

/**
 * Whatever it is given, also by the browser of somebody else, which can send anything. A list that has been tidied stays
 * the same the next time, or two browsers would correct each other for ever.
 */
export function tidyTerms(terms: unknown): string[] {
  if (!Array.isArray(terms)) return [];
  return [...new Set(terms.filter((term) => typeof term === 'string').flatMap(namesIn))];
}
export const termsIn = (text: string) => tidyTerms([text]);

function namesIn(text: string): string[] {
  const plain = text.replace(/[™®©]/g, '').replace(/[、，；｜]/g, '\n').normalize('NFKC').replace(STRANGE, ' ');
  return plain.split(BETWEEN).flatMap((part) => {
    const term = part.replace(/(\p{M}{4})\p{M}+/gu, '$1').replace(BEFORE, ''); // more accents than any script needs
    const name = clean(term, LIMITS.term).replace(AFTER, '');
    return /[\p{L}\p{N}]/u.test(name) ? [name] : [];
  });
}

/**
 * What people may call those who are in the room: "Alex Burlakov", "Alex" and "Burlakov". Short names are left out, because
 * they are easily something else. With somebody called Ai, every "AI" would become "Ai", and with まい, 落ちない became 落ちまい.
 */
export function namesOf(people: readonly string[]): string[] {
  const names = people.filter((person) => !isSound(person)).flatMap((person) => termsIn(person)).flatMap((typed) => {
    // "alex" was typed in a hurry, and "TANAKA Taro" is how some countries show which one is the surname.
    const isSmall = !/\p{Lu}/u.test(typed);
    const name = typed.replace(/[\p{L}\p{M}]+/gu, (word) =>
      isSmall || /^\p{Lu}{4,}$/u.test(word) ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : word,
    );
    if (JAPANESE.test(name)) {
      const parts = name.split(' ');
      // Everyone says 齋藤さん to 齋藤一郎.
      const [surname] = parts.length === 1 ? new Intl.Segmenter('ja', { granularity: 'word' }).segment(name) : [];
      return [parts.join(''), ...parts, surname?.segment ?? ''];
    }
    // Nobody says the number in "Alex 2", and the "van" in a name is no name.
    const parts = name.split(/[\s/_@]+/).map((part) => part.replace(/^[^\p{L}]+|[^\p{L}\p{M}]+$/gu, ''));
    return [name, ...parts.filter((part) => !/^\p{Ll}+$/u.test(part))];
  });
  return [...new Set(names)].filter((name) => name !== NOBODY && isLongEnough(name));
}
const JAPANESE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー ]+$/u;
/** At least three letters, or two Chinese characters or Korean syllables. */
const isLongEnough = (name: string) =>
  !/\p{N}/u.test(name) && (name.match(/\p{L}/gu)?.length ?? 0) >= (/[\p{Script=Han}\p{Script=Hangul}]/u.test(name) ? 2 : 3);

/** Words in letters that have capitals, with the digits and signs in them. */
const WRITTEN = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}][\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{M}\p{N}'’.&+#-]*/gu;
const wordsOf = (text: string) =>
  [...text.matchAll(WRITTEN)].map(({ 0: word, index }) => ({ word: word.replace(/[.'’&-]+$|['’]s\.?$/u, ''), at: index }));
/** Here, a full stop does not end a sentence. */
const TITLE = /(?<![\p{L}\p{N}])(?:Mrs?|Ms|Dra?|Sra?|Prof|St)\.\s*$/u;
/** Here, every noun has a capital. */
const NOUNS_TOO = 'de';
/** And here, no word has one. */
const WITHOUT_CAPITALS: readonly Language[] = ['ar', 'hi', 'ja', 'ko', 'th', 'zh'];
/** Somebody in Japanese, such as 齋藤さん. */
const PERSON = /[\p{Script=Han}\p{Script=Katakana}ー]{2,}(?=さん|様|さま|くん|君|ちゃん|氏|先生)/gu;

/**
 * Names and terms that somebody has put into a text to correct it, so that they are expected from now on. Only those that
 * their letters give away: "HepsiPay", "SONAE", "Tele2", or a word with a capital in the middle of a sentence. In Japanese,
 * also people who are called さん.
 */
export function namesAdded(before: string, after: string, language: Language): string[] {
  const old = new Set(wordsOf(before).map(({ word }) => word));
  const names: string[] = [];
  let end: number | undefined;
  for (const { word, at } of wordsOf(after)) {
    if (old.has(word) || !isName(word, after.slice(0, at), after.slice(at + word.length), language)) continue;
    if (at === end) names.push(`${names.pop()} ${word}`); // "Herlan Wijanarko" is one name
    else names.push(word);
    end = at + word.length + 1;
  }
  const people = language === 'ja' ? (after.match(PERSON) ?? []) : [];
  return tidyTerms([...names, ...people.filter((name) => !before.includes(name))]);
}

function isName(word: string, before: string, after: string, language: Language): boolean {
  const letters = word.match(/\p{L}/gu)?.length ?? 0;
  if (!/\p{Lu}/u.test(word) || letters < (/\p{N}/u.test(word) ? 2 : 3) || /^\p{Lu}['’]\p{Ll}/u.test(word)) return false; // "I'll"
  if (/\p{Ll}\p{Lu}|\p{N}|^\P{Ll}+$/u.test(word)) return true;
  if (WITHOUT_CAPITALS.includes(language)) return true;
  const isFirst = /(?:^|[.?!…:¿¡])[\s"“”„‘’«»()]*$/.test(before) && !TITLE.test(before);
  const isTitle = /^\.\s/.test(after) && TITLE.test(`${word}.`);
  return language !== NOUNS_TOO && !isFirst && !isTitle;
}

/** Whether a text has this name or term in it, as a whole word. Only for Latin letters: others are not the same everywhere. */
export function standsIn(text: string, term: string): boolean {
  if (!/^[\p{Script=Latin}\p{N}\p{P}\p{S}\p{Z}\p{M}]*$/u.test(term)) return false;
  const letter = '[\\p{Script=Latin}\\p{N}]';
  const escaped = term.replace(/[^\p{L}\p{N}\p{Z}]/gu, (sign) => `\\u{${sign.codePointAt(0)!.toString(16)}}`);
  return new RegExp(`(?<!${letter})${escaped}(?!${letter})`, 'u').test(text);
}

/** Puts two changes of the same list together. What either of them has deleted is gone. New terms of the others come last. */
export function merge(before: readonly string[], mine: readonly string[], theirs: readonly string[]): string[] {
  const [old, here, there] = [new Set(before), new Set(mine), new Set(theirs)];
  return [...mine.filter((term) => there.has(term) || !old.has(term)), ...theirs.filter((term) => !here.has(term) && !old.has(term))];
}

/** In whatever order. */
export const isSameList = (one: readonly string[], other: readonly string[]) =>
  one.length === other.length && new Set([...one, ...other]).size === one.length;

/** The newest ones, as many as a room can have. */
export function newestTerms(terms: readonly string[]): string[] {
  const bytes = new TextEncoder();
  let size = 0;
  const tooMany = terms.findLastIndex((term) => (size += bytes.encode(JSON.stringify(term)).length + 1) > LIMITS.termsBytes);
  return terms.slice(Math.max(tooMany + 1, terms.length - LIMITS.terms));
}
