import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OwnCaption } from '../shared/protocol.ts';
import type { Context, Translate, Waiting } from '../src/translate/translator.ts';
import { LiveTranslator } from '../src/translate/live-translator.ts';

const pair = ['en', 'ja'] as const;
const caption = (text: string, final = false, lang = 'en'): OwnCaption => ({ id: 'u1', text, final, lang });
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Translators that are opened, and texts that are translated, only when the test says so. */
function setup(againMs?: number, contextOf = (_: OwnCaption): Context => ({ before: [], terms: [] })) {
  const published: string[] = [];
  const opened: { key: string; open: () => void; fail: () => void; tell: (waiting: Waiting) => void }[] = [];
  const asked: { text: string; context?: Context; answer: () => void; fail: () => void }[] = [];
  const translate: Translate = (text, context) =>
    new Promise((resolve, reject) =>
      asked.push({ text, context, answer: () => resolve(`<${text}>`), fail: () => reject(new Error('gone')) }),
    );
  const live = new LiveTranslator(
    (from, to, tell) =>
      new Promise((resolve, reject) =>
        opened.push({ key: `${from}-${to}`, open: () => resolve(translate), fail: () => reject(new Error('no network')), tell }),
      ),
    ({ text, final, translation }) => published.push(`${text}${final ? '.' : '…'} ${translation}`),
    () => {},
    contextOf,
    againMs,
  );
  return { live, published, opened, asked };
}

test('a caption is translated again as it grows, but not from its first few words', async () => {
  const { live, published, opened, asked } = setup();
  live.prepare(pair);
  opened[0]!.open();
  for (const text of ['I', 'I think we', 'I think we should go']) live.add(caption(text), pair);
  await settled();
  assert.deepEqual(asked.map((a) => a.text), ['I think we should go']);
  live.add(caption('I think we should go home now'), pair);
  asked[0]!.answer();
  await settled();
  // Behind by a few words, but better than nothing.
  assert.deepEqual(published, ['I think we should go home now… <I think we should go>']);
  live.add(caption('I think we should go home.', true), pair);
  asked[1]!.answer();
  await settled();
  assert.equal(published.length, 1, 'a finished caption only gets its own translation');
  asked[2]!.answer();
  await settled();
  assert.equal(published[1], 'I think we should go home.. <I think we should go home.>');
});

test('a translation is not attached to a text in another language, nor to one that is not wanted any more', async () => {
  const { live, published, opened, asked } = setup();
  live.prepare(['ja', 'en']);
  assert.deepEqual(opened.map((o) => o.key), ['ja-en', 'en-ja']);
  opened.forEach((o) => o.open());
  live.add(caption('Let me share my screen'), pair);
  await settled();
  live.add(caption('では、画面を共有します', false, 'ja'), pair);
  asked[0]!.answer();
  await settled();
  assert.deepEqual(published, []);
  live.forget(); // they have left the room
  asked[1]!.answer();
  await settled();
  assert.deepEqual(published, []);
});

test('a translator that stops working is opened again for the same caption', async () => {
  const { live, published, opened, asked } = setup();
  live.add(caption('Good morning everyone.', true), pair);
  opened[0]!.open();
  await settled();
  asked[0]!.fail();
  await settled();
  opened[1]!.open();
  await settled();
  asked[1]!.answer();
  await settled();
  assert.deepEqual(published, ['Good morning everyone.. <Good morning everyone.>']);
});

test('one that cannot be loaded is tried again on purpose or after a while, and only mentioned where it matters', async () => {
  const { live, opened } = setup(100);
  live.prepare(pair);
  assert.match(live.message(pair), /Loading/);
  opened[0]!.fail();
  opened[1]!.open();
  await settled();
  for (const text of ['One two three four', 'One two three four five']) live.add(caption(text), pair);
  await settled();
  assert.equal(opened.length, 2);
  assert.match(live.message(pair), /could not be loaded \(no network\)/);
  assert.equal(live.message(['en', 'fr']), '');
  live.prepare(pair);
  assert.deepEqual(opened.map((o) => o.key), ['en-ja', 'ja-en', 'en-ja']);
  opened[2]!.fail();
  await new Promise((resolve) => setTimeout(resolve, 110));
  live.add(caption('One two three four five six'), pair);
  assert.equal(opened.length, 4);
  opened[3]!.open();
  await settled();
  assert.equal(live.message(pair), '');
});

test('people read what the translator is waiting for, the most important thing first', async () => {
  const { live, opened } = setup();
  live.prepare(pair);
  opened[0]!.tell(12);
  assert.equal(live.message(pair), 'Loading the translator: 12 of about 100 MB');
  opened[1]!.tell('trouble');
  assert.match(live.message(pair), /The connection broke off/);
  opened[0]!.tell('click');
  assert.match(live.message(pair), /Click or press a key to also translate from English/);
  opened[1]!.fail();
  await settled();
  assert.match(live.message(pair), /could not be loaded/);
});

test('what was said before the translator was ready is translated later, also after a failure', async () => {
  const { live, published, opened, asked } = setup(0);
  const say = (id: string, text: string) => live.add({ id, text, final: true, lang: 'en' }, pair);
  say('u1', 'First.');
  await settled();
  opened[0]!.fail();
  await settled();
  say('u2', 'Second.');
  opened[1]!.open();
  await settled();
  asked.forEach((a) => a.answer());
  await settled();
  assert.deepEqual(published, ['First.. <First.>', 'Second.. <Second.>']);
});

test('while a slow translator is busy, only the newest version of a caption waits for it', async () => {
  const { live, published, opened, asked } = setup();
  live.prepare(pair);
  opened.forEach((o) => o.open());
  for (const text of ['One two three four', 'One two three four five', 'One two three four five six']) {
    live.add(caption(text), pair);
    await settled();
  }
  live.add({ ...caption('Another one from before.', true), id: 'u0' }, pair);
  await settled();
  assert.deepEqual(asked.map((a) => a.text), ['One two three four', 'Another one from before.']);
  live.add(caption('一二三四五六七八', true, 'ja'), pair); // it was the other language after all
  asked[0]!.fail();
  await settled();
  assert.deepEqual(asked.slice(2).map((a) => a.text), ['一二三四五六七八']);
  asked.slice(1).forEach((a) => a.answer());
  await settled();
  assert.deepEqual(published, ['Another one from before.. <Another one from before.>', '一二三四五六七八. <一二三四五六七八>']);
});

test('after a change of the translators, they are opened anew when somebody needs them', async () => {
  const { live, published, opened, asked } = setup();
  live.add(caption('Good morning everyone.', true), pair);
  opened[0]!.open();
  await settled();
  live.startOver();
  asked[0]!.fail(); // the old one was closed
  await settled();
  assert.equal(opened.length, 1);
  live.add({ ...caption('Good evening everyone.', true), id: 'u2' }, pair);
  assert.equal(opened.length, 2);
  opened[1]!.open();
  await settled();
  asked[1]!.answer();
  await settled();
  assert.deepEqual(published, ['Good evening everyone.. <Good evening everyone.>']);
});

test('the translator is told what was said until then', async () => {
  const before: Context['before'][number][] = [];
  const { live, opened, asked } = setup(undefined, () => ({ before: [...before], terms: [] }));
  live.prepare(pair);
  before.push({ from: 'We sell parts.', to: '部品を売っています。' });
  live.add(caption('What is the volume like?', true), pair); // while the translator is still loading
  before.push({ from: 'To a car maker.', to: '自動車メーカーにです。' });
  opened[0]!.open();
  await settled();
  assert.deepEqual(asked[0]!.context!.before.map(({ from }) => from), ['We sell parts.', 'To a car maker.']);
});
