// Which words of a text the speech model was not sure of, and what else they could be. People know what they have said, so
// they can choose better than any model.

import { changeIn, spacedWords, type Change, type Span } from './changes.ts';
import type { Reader } from './second-look.ts';
import { wordsOf } from './sounds.ts';
import { hasSpaces, type Part } from './tinyasr/terms.ts';

export interface Writer extends Reader {
  /** The text that some tokens stand for. */
  text(tokens: readonly number[]): string;
}

/** Of the words that Cohere's model is less sure of than this, 60 % are wrong, and a third of all wrong ones are among them. */
const SURE = 0.7;
/** Less likely tokens hardly ever lead to the right word. */
const LEAST = Math.log(0.01);
/** Then there is no need to look at the others. */
const CERTAIN = Math.log(0.99);
/** So many different ways to go on are tried for a word. Each takes about as long as writing two or three words. */
const BRANCHES = 8;
/** If the model is not back in the old text after so many tokens, it has written something else altogether. */
const LONGEST = 6;
/** How many to offer. */
const OPTIONS = 4;

/** Names and terms from the list are right, even if they look unlikely to the model. */
export async function findDoubts(parts: readonly Part[], language: string, reader: Writer): Promise<Span[]> {
  const text = parts.map(({ text }) => text).join('');
  if (!text) return [];
  const tokens = reader.tokens(text);
  const opinion = await reader.read(tokens);
  const terms: Span[] = [];
  let length = 0;
  for (const part of parts) {
    if (part.term) terms.push({ from: length, to: length + part.text.length });
    length += part.text.length;
  }
  return wordsIn(text, language, tokens, reader)
    .filter((word) => !terms.some((term) => overlap(term, word)))
    .filter(({ begin, end }) => {
      let sure = 1;
      for (let i = begin; i < end && sure >= SURE; i++) {
        const scores = opinion(i);
        const own = scores[tokens[i]!]!;
        sure *= own > CERTAIN ? Math.exp(own) : surenessOf(tokens[i]!, othersAt(scores, tokens[i]!, reader), i === begin);
      }
      return sure < SURE;
    })
    .map(({ from, to }) => ({ from, to }));
}

/**
 * What else the model has considered for a word, the most likely first. It can replace some words around it, too. Without a
 * text, nobody may have said the word.
 */
export async function otherWords(text: string, doubt: Span, language: string, reader: Writer): Promise<Change[]> {
  const tokens = reader.tokens(text);
  const words = wordsIn(text, language, tokens, reader);
  const word = words.find((word) => overlap(word, doubt));
  if (!word) return [];
  const opinion = await reader.read(tokens);
  const branches: { at: number; token: number; likely: number }[] = [];
  for (let at = word.begin; at < word.end; at++) {
    for (const other of othersAt(opinion(at), tokens[at]!, reader)) {
      if (!other.isSame && !(other.isSign && at === word.begin)) branches.push({ at, ...other });
    }
  }
  const seams = new Set([...words.flatMap(({ begin, end }) => [begin, end]), tokens.length]);
  const found = new Map<string, Change & { likely: number }>();
  for (const { at, token, likely } of branches.toSorted((a, b) => b.likely - a.likely).slice(0, BRANCHES)) {
    const before = tokens.slice(0, at);
    const other = token === reader.end ? { text: reader.text(before), likely: 1 } : await goOn([...before, token], tokens, at, seams, reader);
    if (!other || other.text.includes('\ufffd')) continue; // a part of a character
    const letters = lettersOf(other.text);
    if (letters === lettersOf(text) || found.has(letters)) continue;
    const change = changeIn(text, other.text, language, word);
    // Nobody who taps on a word expects that others go away with it.
    if (split(change.text, language).length < split(text.slice(change.from, change.to), language).length - 1) continue;
    found.set(letters, { ...change, likely: likely * other.likely });
  }
  return [...found.values()].toSorted((a, b) => b.likely - a.likely).slice(0, OPTIONS).map(({ likely: _, ...change }) => change);
}

interface Other {
  token: number;
  likely: number;
  /** The same letters, but small ones or capitals. */
  isSame: boolean;
  /** Only a comma, for example. */
  isSign: boolean;
}

/** What could have come instead of a token, including itself. */
function othersAt(scores: Float32Array, own: number, reader: Writer): Other[] {
  const others: Other[] = [];
  const letters = lettersOf(reader.text([own]));
  scores.forEach((score, token) => {
    if (score < LEAST && token !== own) return;
    const text = reader.text([token]);
    const isSame = token === own || (!!letters && lettersOf(text) === letters);
    others.push({ token, likely: Math.exp(score), isSame, isSign: /^[\p{P}\s]+$/u.test(text) });
  });
  return others;
}

/** How sure the model was of a token, whatever its capitals. If a word begins there, a comma before it does not matter. */
function surenessOf(own: number, others: Other[], isFirst: boolean): number {
  const sum = (some: Other[]) => some.reduce((sum, { likely }) => sum + likely, 0);
  const signs = isFirst ? sum(others.filter(({ token, isSign }) => isSign && token !== own)) : 0;
  return sum(others.filter(({ isSame }) => isSame)) / (1 - signs);
}

const lettersOf = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
const overlap = (one: Span, other: Span) => one.from < other.to && one.to > other.from;

/**
 * Lets the model write on until it is back in the old text, at the end or the beginning of a word. `at` is where it has
 * left that, and `seams` are those places.
 */
async function goOn(
  begun: number[], old: readonly number[], at: number, seams: Set<number>, reader: Writer,
): Promise<{ text: string; likely: number } | undefined> {
  let likely = 1;
  for (let i = 0; i < LONGEST; i++) {
    const scores = (await reader.read(begun))(begun.length);
    const next = scores.indexOf(Math.max(...scores));
    // Usually it has replaced as many tokens as it has written.
    const far = (position: number) => Math.abs(position - begun.length);
    let back: number | undefined;
    for (let k = at; k <= Math.min(old.length, begun.length + LONGEST); k++) {
      if (seams.has(k) && (old[k] ?? reader.end) === next && (back === undefined || far(k) < far(back))) back = k;
    }
    if (back !== undefined) return { text: reader.text([...begun, ...old.slice(back)]), likely };
    if (next === reader.end) return { text: reader.text(begun), likely };
    begun.push(next);
    likely *= Math.exp(scores[next]!);
  }
  return undefined;
}

const split = (text: string, language: string): Span[] => (hasSpaces(language) ? spacedWords(text) : wordsOf(text, language));

interface Word extends Span {
  /** Its tokens. */
  begin: number;
  end: number;
}

/** Where there are no spaces, a token can belong to two words. Then they count as one. */
function wordsIn(text: string, language: string, tokens: readonly number[], reader: Reader): Word[] {
  /** How many tokens there are up to a position, if it is not in the middle of one. */
  const upTo = (at: number) => {
    const before = text.slice(0, at).trimEnd();
    const some = before ? reader.tokens(before) : [];
    return some.every((token, i) => token === tokens[i]) ? some.length : undefined;
  };
  const words: Word[] = [];
  let open: { from: number; begin: number } | undefined;
  for (const { from, to } of split(text, language)) {
    const begin = upTo(from);
    if (begin !== undefined) open = { from, begin };
    const end = upTo(to);
    if (!open || end === undefined) continue;
    words.push({ ...open, to, end });
    open = undefined;
  }
  return words;
}
