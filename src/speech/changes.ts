// What has been changed in a text, by a person or by a model.

import { hasSpaces } from './tinyasr/terms.ts';

/** A part of a text, in characters. */
export interface Span {
  from: number;
  to: number;
}
/** A part of a text, and what stands there instead of it. */
export interface Change extends Span {
  text: string;
}

/** The words of a text in a language with spaces. "It's" is one, and so is "Node.js". */
export const spacedWords = (text: string): Span[] =>
  [...text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’.&-][\p{L}\p{M}\p{N}]+)*/gu)].map(({ 0: word, index }) => ({ from: index, to: index + word.length }));

/** What to replace to get from one text to another: whole words, and at least `least`. */
export function changeIn(before: string, after: string, language: string, least?: Span): Change {
  let from = 0;
  while (from < before.length && before[from] === after[from]) from++;
  let same = 0;
  while (same < Math.min(before.length, after.length) - from && before.at(-1 - same) === after.at(-1 - same)) same++;
  let to = before.length - same;
  if (least) [from, to] = [Math.min(from, least.from), Math.max(to, least.to)];
  const later = after.length - before.length;
  if (hasSpaces(language)) {
    // The old word and the new one can begin or end with the same letters.
    const around = (text: string, at: number) => spacedWords(text).find((word) => word.from < at && word.to > at) ?? { from: at, to: at };
    const [begin, end] = [from, to];
    from = Math.min(around(before, begin).from, around(after, begin).from);
    to = Math.max(around(before, end).to, around(after, end + later).to - later);
  }
  return { from, to, text: after.slice(from, to + later) };
}

/** Where some parts of a text are after a change, without those that were changed. */
export function unchanged(parts: readonly Span[], before: string, after: string, language: string): Span[] {
  const change = changeIn(before, after, language);
  const later = after.length - before.length;
  return parts.flatMap(({ from, to }) =>
    to <= change.from ? [{ from, to }] : from >= change.to ? [{ from: from + later, to: to + later }] : [],
  );
}
