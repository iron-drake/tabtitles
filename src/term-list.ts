// The names and terms to expect in a room, as people type them: one per line. Several can edit the same list at once.

import { LIMITS, NOBODY, clean } from '../shared/protocol.ts';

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
  const names = people.flatMap((person) => termsIn(person)).flatMap((typed) => {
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
