import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findDoubts, otherWords, type Writer } from '../src/speech/doubts.ts';

/**
 * A model that has written `own`, with a stroke between the tokens of a word. `thoughts` are what it has considered after
 * some words, and how likely each was. Otherwise, it is sure of its own text.
 */
function pretend(own: string, thoughts: Record<string, Record<string, number>>) {
  const pieces = own.match(/[\s|]?[\p{L}\p{N}'’]+|[^\s\p{L}\p{N}|]/gu)!.map((piece) => piece.replace('|', ''));
  const known = [...new Set(['', ...pieces, ...Object.values(thoughts).flatMap(Object.keys), ...own])];
  const byLength = known.toSorted((a, b) => b.length - a.length);
  const text = (tokens: readonly number[]) => tokens.map((token) => known[token]).join('').trim();
  const written = pieces.join('');
  const after = (before: string) => {
    const [last] = Object.keys(thoughts).filter((words) => (words ? before.endsWith(words) : !before)).toSorted((a, b) => b.length - a.length);
    if (last !== undefined) return thoughts[last]!;
    const next = pieces.find((_, i) => pieces.slice(0, i).join('') === before);
    return { [next ?? '']: 0.99 };
  };
  const reader: Writer & { count: number; written: string } = {
    written,
    count: 0,
    end: 0,
    text,
    tokens(text) {
      const tokens: number[] = [];
      for (let rest = text; rest; ) {
        const piece = byLength.find((piece) => piece && rest.startsWith(piece));
        assert.ok(piece, `no token for "${rest}"`);
        tokens.push(known.indexOf(piece));
        rest = rest.slice(piece.length);
      }
      return tokens;
    },
    async read(tokens) {
      reader.count++;
      return (position) => {
        const likely = after(tokens.slice(0, position).map((token) => known[token]).join(''));
        return Float32Array.from(known, (piece) => Math.log(likely[piece] ?? 1e-9));
      };
    },
  };
  return reader;
}

async function marked(reader: ReturnType<typeof pretend>, language = 'en', terms: string[] = []): Promise<string[]> {
  const parts = terms.length ? reader.written.split(new RegExp(`(${terms.join('|')})`)) : [reader.written];
  const doubts = await findDoubts(parts.map((text) => ({ text, term: terms.includes(text) })), language, reader);
  return doubts.map(({ from, to }) => reader.written.slice(from, to));
}
/** The whole text with each of the options. */
async function options(reader: ReturnType<typeof pretend>, word: string, language = 'en'): Promise<string[]> {
  const from = reader.written.indexOf(word);
  const { written } = reader;
  return (await otherWords(written, { from, to: from + word.length }, language, reader)).map(
    (other) => `${written.slice(0, other.from)}[${other.text}]${written.slice(other.to)}`,
  );
}

test('words that the model was not sure of are doubtful', async () => {
  const reader = pretend('Thanks, Kristen. I met him at Kupri|anova.', {
    'Thanks,': { ' Kristen': 0.5, ' Kirsten': 0.4 },
    ' met': { ' him': 0.8, ' them': 0.2 },
    ' at': { ' Kupri': 0.8, ' Cupri': 0.2 },
    ' Kupri': { anova: 0.8, ova: 0.1 },
  });
  assert.deepEqual(await marked(reader), ['Kristen', 'Kuprianova'], 'it was 80 % sure of both halves, which makes 64 %');
  assert.deepEqual(await marked(reader, 'en', ['Kristen']), ['Kuprianova'], 'names from the list are right');
  assert.deepEqual(await findDoubts([], 'en', reader), []);
});

test('whether there is a capital or a comma is no doubt about a word', async () => {
  const reader = pretend('Well, I met him in May.', {
    '': { Well: 0.5, well: 0.48 },
    Well: { ',': 0.5, ' I': 0.3, '.': 0.2 },
    ' met': { ' him': 0.5, ',': 0.3, ' -': 0.15 },
    ' in': { ' May': 0.5, ' may': 0.45 },
  });
  assert.deepEqual(await marked(reader), []);
});

test('it offers what the model has considered, and goes on with the old text', async () => {
  const reader = pretend('Thanks, Kristen. I met him.', {
    'Thanks,': { ' Kristen': 0.5, ' Kirsten': 0.2, ' Kirst': 0.25, ' kristen': 0.02, ' Chris': 0.02, ' Tom': 0.001 },
    ' Kirsten': { '.': 0.9 },
    ' Kirst': { y: 0.5, ie: 0.4 },
    y: { '.': 0.9 },
    ' Chris': { ' was': 0.9 },
    ' was': { ' there': 0.9 },
    ' there': { ' was': 0.9 },
  });
  assert.deepEqual(await options(reader, 'Kristen'), ['Thanks, [Kirsten]. I met him.', 'Thanks, [Kirsty]. I met him.'], 'the most likely first');
  assert.deepEqual(await options(reader, '. '), [], 'there is no word');
});

test('the words around it can be wrong, too, or nobody has said it', async () => {
  const names = pretend('Mr. Her|land Vij|an|arko as director.', {
    ' Her': { land: 0.5, lan: 0.4 },
    lan: { ' Wij': 0.9 },
    ' Wij': { an: 0.9 },
    'Wijan': { arko: 0.9 },
    'Wijanarko': { ' as': 0.9 },
  });
  assert.deepEqual(await options(names, 'Herland'), ['Mr. [Herlan Wijanarko] as director.'], 'not back in the middle of a word');

  const article = pretend('Mas, a CEO, is here.', { 'Mas,': { ' a': 0.5, ' CEO': 0.3, ' the': 0.2 }, ' CEO': { ',': 0.9 }, ' the': { ' CEO': 0.9 } });
  assert.deepEqual(await options(article, 'a CEO'), ['Mas, []CEO, is here.', 'Mas, [the] CEO, is here.']);

  const beginning = pretend('The program has been good.', { '': { The: 0.5, Our: 0.4 }, Our: { ' new': 0.9 }, ' new': { ' program': 0.9 } });
  assert.deepEqual(await options(beginning, 'The'), ['[Our new] program has been good.']);
});

test('it never offers to remove more than the word', async () => {
  const last = pretend('I think so. Yeah.', { 'so.': { ' Yeah': 0.5, '': 0.4 } });
  assert.deepEqual(await options(last, 'Yeah'), ['I think so.[]']);
  const first = pretend('I think so. Yeah, we went home.', { 'so.': { ' Yeah': 0.5, '': 0.4 } });
  assert.deepEqual(await options(first, 'Yeah'), [], 'the rest would be gone as well');
  const two = pretend('Well, you know, it is late.', { ',': { ' you': 0.5, ' it': 0.3 } });
  assert.deepEqual(await options(two, 'you'), []);
});

test('without spaces, it is about words as well', async () => {
  const reader = pretend('道下|美|咲|です。', { 美: { 咲: 0.5, 里: 0.4 }, 里: { です: 0.9 } });
  assert.deepEqual(await marked(reader, 'ja'), ['美咲']);
  assert.deepEqual(await options(reader, '美咲', 'ja'), ['道下[美里]です。']);
});
