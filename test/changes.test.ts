import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeIn, unchanged } from '../src/speech/changes.ts';

test('a change consists of whole words', () => {
  const change = (before: string, after: string, language = 'en') => {
    const { from, to, text } = changeIn(before, after, language);
    return `${before.slice(0, from)}[${before.slice(from, to)}|${text}]${before.slice(to)}`;
  };
  assert.equal(change('Thanks, Kristen.', 'Thanks, Kirsten.'), 'Thanks, [Kristen|Kirsten].');
  assert.equal(change('I met Ann here.', 'I met Anna here.'), 'I met [Ann|Anna] here.');
  assert.equal(change("So there's one.", "But it's one."), "[So there's|But it's] one.");
  assert.equal(change('Mas, a CEO, is', 'Mas, CEO, is'), 'Mas, [a |]CEO, is');
  assert.equal(change('one two two three', 'one two three'), 'one two [two three|three]');
  assert.equal(change('same', 'same'), 'same[|]');
  assert.equal(change('', 'new'), '[|new]');
  assert.equal(change('道下美咲です。', '道下美里です。', 'ja'), '道下美[咲|里]です。', 'where nobody can see the words, only the letters');
  assert.deepEqual(changeIn('道下美咲です。', '道下美里です。', 'ja', { from: 2, to: 4 }), { from: 2, to: 4, text: '美里' });
});

test('the other parts of a text move with a change', () => {
  const before = 'Miss Anna from Gas Bank is here.';
  const parts = ['Miss', 'Gas', 'here'].map((word) => ({ from: before.indexOf(word), to: before.indexOf(word) + word.length }));
  const left = (after: string) => unchanged(parts, before, after, 'en').map(({ from, to }) => after.slice(from, to));
  assert.deepEqual(left('Ms. Anna from Gas Bank is here.'), ['Gas', 'here']);
  assert.deepEqual(left('Miss Anna from Gazprom Bank is here.'), ['Miss', 'here']);
  assert.deepEqual(left('Misses Anna from Gas Bank is here.'), ['Gas', 'here'], 'it begins in the same way, but is another word');
  assert.deepEqual(left('Miss Anna from Gas Bank is here. Yes.'), ['Miss', 'Gas', 'here']);
  assert.deepEqual(left('Something else'), []);
});
