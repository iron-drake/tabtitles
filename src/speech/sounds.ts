// Finds the words of a text that sound like a term. This only looks at the letters, so it is a rough guess.

import { hasSpaces } from './tinyasr/terms.ts';

/** Letters that are easily mistaken for each other. */
const ALIKE = ['aeiouy', 'bpvfw', 'dtj', 'gkcq', 'szcxj', 'mn', 'lr', 'uw', 'hf'];
const code = (letter: string) => letter.charCodeAt(0);
/** What it costs to replace one letter by another one, for those of the Latin alphabet. */
const REPLACE = new Float32Array(128 * 128).fill(1);
for (const group of ALIKE) for (const a of group) for (const b of group) REPLACE[code(a) * 128 + code(b)] = 0.4;
for (let i = 0; i < 128; i++) REPLACE[i * 128 + i] = 0;
const replace = (a: number, b: number) => (a < 128 && b < 128 ? REPLACE[a * 128 + b]! : a === b ? 0 : 1);
const [VOWELS, SMALL, H] = [new Set([...'aeiouy'].map(code)), new Set([...'iou'].map(code)), code('h')];
const omit = (letter: number, before: number) => (letter === before ? 0.2 : VOWELS.has(letter) ? 0.5 : letter === H ? 0.3 : 1);
/** Japanese puts a vowel after nearly every consonant: "webhook" becomes "uebufukku". */
const add = (letter: number, before: number) =>
  SMALL.has(letter) && before >= 0 && !(VOWELS.has(before) && before !== code('y')) ? 0.12 : omit(letter, before);

/** How something sounds: its letters, and what it costs to leave each of them out, or for Japanese to have added it. */
interface Sound {
  letters: Uint16Array;
  omit: Float32Array;
  add: Float32Array;
}
function soundOf(text: string): Sound {
  const letters = Uint16Array.from(text.slice(0, LONGEST), code);
  const costs = (cost: (letter: number, before: number) => number) => Float32Array.from(letters, (letter, i) => cost(letter, i ? letters[i - 1]! : -1));
  return { letters, omit: costs(omit), add: costs(add) };
}
const LONGEST = 100;
let row = new Float32Array(LONGEST + 1);
let next = new Float32Array(LONGEST + 1);

/** How many letters have to change to get from a word to what was heard. Some count less than others. Stops at `most`. */
function difference(word: Sound, heard: Sound, asJapanese = false, most = Infinity): number {
  const more = asJapanese ? heard.add : heard.omit;
  const { length } = heard.letters;
  row[0] = 0;
  for (let k = 0; k < length; k++) row[k + 1] = row[k]! + more[k]!;
  for (let i = 0; i < word.letters.length; i++) {
    const letter = word.letters[i]!;
    const less = word.omit[i]!;
    let least = (next[0] = row[0]! + less);
    for (let k = 0; k < length; k++) {
      const cost = Math.min(row[k + 1]! + less, next[k]! + more[k]!, row[k]! + replace(letter, heard.letters[k]!));
      next[k + 1] = cost;
      if (cost < least) least = cost;
    }
    if (least > most) return least;
    [row, next] = [next, row];
  }
  return row[length]!;
}

const HIRAGANA =
  'a a i i u u e e o o ka ga ki gi ku gu ke ge ko go sa za shi ji su zu se ze so zo ta da chi ji - tsu zu te de to do na ni nu ne no ' +
  'ha ba pa hi bi pi fu bu pu he be pe ho bo po ma mi mu me mo ya ya yu yu yo yo ra ri ru re ro wa wa i e o n vu ka ke';
const kana = new Map(
  HIRAGANA.split(' ').flatMap((sound, i) =>
    [0x3041, 0x30a1].map((first) => [String.fromCharCode(first + i), sound === '-' ? '' : sound] as const),
  ),
);

/** Only letters and digits, without accents. Kana as they sound, so that ウェブフック can be compared with "webhook". */
const letters = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/[ぁ-ゖァ-ヶ]/g, (sign) => kana.get(sign)!)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/ph/g, 'f')
    .replace(/ß/g, 'ss')
    .replace(/[^\p{L}\p{N}]|ー/gu, '');

/** "CS2" if somebody says it letter by letter, in English and in Japanese. */
const ENGLISH = 'ay bee see dee ee ef jee aych ai jay kay el em en oh pee kyu ar es tee yu vee doubleyu eks wai zee zero one two three four five six seven eight nine';
const JAPANESE = 'ei bi shi di i efu ji eichi ai jei kei eru emu enu o pi kyu aru esu ti yu bui daburyu ekusu wai zetto zero wan tsu suri fo faibu shikusu sebun eito nain';
const spelling = (names: string) => new Map([...'abcdefghijklmnopqrstuvwxyz0123456789'].map((sign, i) => [sign, names.split(' ')[i]!]));
const [english, japanese] = [spelling(ENGLISH), spelling(JAPANESE)];
const spell = (text: string, names: ReadonlyMap<string, string>) => [...text.toLowerCase()].map((sign) => names.get(sign) ?? '').join('');
const isAbbreviation = (word: string) => /^(?=.*\p{Lu})[\p{Lu}\p{N}]{2,5}s?$/u.test(word);

/** What becomes of an English spelling in Japanese, in this order. Nothing but the most frequent. */
const LOANS: [RegExp, string][] = [
  [/tions?\b|tion/g, 'shon'], [/s?sion/g, 'jon'], [/ture\b/g, 'cha'], [/tch/g, 'ch'], [/ck/g, 'k'], [/qu/g, 'ku'], [/x/g, 'kus'],
  [/ph/g, 'f'], [/th/g, 's'], [/igh/g, 'ai'], [/dge?/g, 'j'], [/g(?=[eiy])/g, 'j'], [/s?c(?=[eiy])/g, 's'], [/c(?!h)/g, 'k'], [/ch/g, 'chi'],
  [/(?<=[^aeiou])le\b/g, 'uru'], [/(?<=[^aeiouy])e(?=s?\b)/g, ''], [/ee|ea/g, 'i'], [/oo/g, 'u'], [/or(?![aeiouy])/g, 'o'],
  [/[aeiu]r(?![aeiouy])/g, 'a'], [/ow|ou/g, 'au'], [/ay|ai/g, 'ei'], [/l/g, 'r'], [/v/g, 'b'], [/m(?=[bp])/g, 'n'], [/y\b/g, 'i'], [/(.)\1/g, '$1'],
];
function asLoan(term: string): string[] {
  const words = term.split(/[^\p{L}\p{N}]+/u).flatMap((word) => word.split(/(?<=\p{Ll})(?=\p{Lu})/u));
  const loan = (word: string) => LOANS.reduce((sound, [from, to]) => sound.replace(from, to), word.toLowerCase());
  return [words.map(loan).join(''), words.map((word) => (isAbbreviation(word) ? spell(word, japanese) : loan(word))).join('')];
}

const isLatin = (text: string) => /\p{Script=Latin}/u.test(text) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
const isKana = (text: string) => /^[\p{Script=Hiragana}\p{Script=Katakana}ー・\s]+$/u.test(text);

/** Remembers the last results, because the same words are compared with every term. */
export function remembering<Result>(make: (text: string) => Result): (text: string) => Result {
  const known = new Map<string, Result>();
  return (text) => {
    let result = known.get(text);
    if (result === undefined) {
      if (known.size > 5000) known.clear();
      known.set(text, (result = make(text)));
    }
    return result;
  };
}
const unique = (sounds: string[]) => [...new Set(sounds)].filter(Boolean).map(soundOf);

/** The ways in which some words can sound, in letters. */
const soundsOf = remembering((text) => ({
  usual: unique([letters(text), letters(text.replace(/\p{Lu}{2,}(?!\p{Ll}{2})|\d/gu, (part) => spell(part, english)))]),
  isKana: isKana(text),
}));
/** And how an English one sounds in Japanese. */
const loansOf = remembering((term) => (isLatin(term) ? unique([letters(term), ...asLoan(term)]) : undefined));

/**
 * How different a term sounds from some words of a text, for each letter: 0 is the same, and 1 has nothing in common.
 * From `most` on, it does not matter how much more it is.
 */
export function unlike(term: string, heard: string, most = 1): number {
  const said = soundsOf(heard);
  const loans = said.isKana ? loansOf(term) : undefined;
  let least = Math.min(1, most);
  for (const sound of loans ?? soundsOf(term).usual) {
    const length = Math.max(3, sound.letters.length);
    for (const each of said.usual) {
      least = Math.min(least, difference(sound, each, !!loans, least * length) / length);
    }
  }
  return least;
}

export interface Word {
  from: number;
  to: number;
}

export function wordsOf(text: string, language: string): Word[] {
  if (hasSpaces(language)) {
    // "Bernd's" are two words, because the name could be another one.
    return [...text.matchAll(/[\p{L}\p{M}\p{N}]+(?:[.&][\p{L}\p{M}\p{N}]+)*/gu)].map(({ 0: word, index }) => ({ from: index, to: index + word.length }));
  }
  const words: Word[] = [];
  for (const { segment, index, isWordLike } of new Intl.Segmenter(language, { granularity: 'word' }).segment(text)) {
    if (!isWordLike) continue;
    const last = words.at(-1);
    // ウェブフック comes as ウ, ェ, ブ and フック.
    const isPiece =
      last?.to === index &&
      (/^[ァィゥェォッャュョー]/.test(segment) || (last.to - last.from < 3 && /^[ァ-ヺー]+$/.test(text.slice(last.from, index) + segment)));
    if (isPiece) last.to = index + segment.length;
    else words.push({ from: index, to: index + segment.length });
  }
  return words;
}

/** So many words can stand for one word of a term, as in "see ass too" for "CS2". */
const MORE = 3;
/** The number of words in a term. The name of the language comes before it. */
const lengthOf = remembering((text) => wordsOf(text.slice(3), text.slice(0, 2)).length);

/** So many words of a text could be the term, at most. */
export const mostWords = (term: string, language: string) => lengthOf(`${language} ${term}`) + MORE;

/** Puts a term into a text without spaces, apart from other words with Latin letters: DHCPサーバー becomes "DHCP server". */
export function insert(before: string, term: string, after: string): string {
  const [ends, begins] = [/[\p{Script=Latin}\p{N}]$/u, /^[\p{Script=Latin}\p{N}]/u];
  const spaceBefore = ends.test(before) && begins.test(term) ? ' ' : '';
  const spaceAfter = ends.test(term) && begins.test(after) ? ' ' : '';
  return before + spaceBefore + term + spaceAfter + after;
}

/** Katakana that sound more different from a term than this are probably another word. */
const SAME = 0.3;
/** Short words are easily alike by chance, so this comes on top for every term. */
const CHANCE = 0.6;

/** Japanese speech models often write English words in katakana. These become the terms again that they sound like. */
export function fromKatakana(text: string, terms: readonly string[]): string {
  const latin = terms.filter(isLatin);
  const words = latin.length ? wordsOf(text, 'ja') : [];
  let result = '';
  let end = 0;
  for (let i = 0; i < words.length; ) {
    let best: { term: string; words: number; to: number; unlike: number } | undefined;
    for (let k = 1; i + k <= words.length; k++) {
      const { to } = words[i + k - 1]!;
      const heard = text.slice(words[i]!.from, to);
      if (!/^[ァ-ヺー・\s]+$/.test(heard)) break;
      // Not from the middle of a syllable, such as ェ, and not up to there.
      if (heard.length < 2 || /^[ァィゥェォッャュョー]/.test(heard) || /[ァィゥェォャュョー]/.test(text[to] ?? '')) continue;
      const [said] = soundsOf(heard).usual;
      if (!said) continue;
      for (const term of latin) {
        const different = Math.min(
          ...loansOf(term)!.map((sound) => {
            const length = Math.max(3, sound.letters.length, 0.7 * said.letters.length);
            return (difference(sound, said, true, length) + CHANCE) / length;
          }),
        );
        // If two are about as good, the one that explains more of the text.
        if (different < SAME && (!best || different < best.unlike - 0.03 || (different < best.unlike + 0.03 && k > best.words))) {
          best = { term, words: k, to, unlike: different };
        }
      }
    }
    if (best) {
      result = insert(result + text.slice(end, words[i]!.from), best.term, '');
      end = best.to;
      if (/^[\p{Script=Latin}\p{N}]/u.test(text.slice(end))) result += ' ';
    }
    i += best?.words ?? 1;
  }
  return result + text.slice(end);
}
