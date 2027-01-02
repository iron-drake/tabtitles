import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Caption } from '../shared/protocol.ts';
import { Conversation } from '../src/conversation.ts';

const NOON = Date.UTC(2027, 0, 2, 12, 0, 5);
const region = { locale: 'en-GB', timeZone: 'UTC' };

let count = 0;
const caption = (speaker: string, text: string, more: Partial<Caption> = {}): Caption => ({
  id: `${++count}`, speaker, name: speaker, color: 0, text, final: true, lang: 'en', at: NOON, ...more,
});
const textOf = (...captions: Caption[]) => {
  const conversation = new Conversation();
  for (const each of captions) conversation.add(each);
  return conversation.asText(['en', 'ja'], region);
};

test('the text says who said what and when, with the translation', () => {
  const text = textOf(
    caption('Ann', 'Good morning.', { translation: 'おはようございます。' }),
    caption('健太', 'おはよう。', { lang: 'ja', translation: 'Morning.', at: NOON + 65_000 }),
  );
  const [, date = ''] = text.split('\n'); // versions of Node write it in slightly different ways
  assert.match(date, /2 January 2027.+12:00.+12:01/);
  assert.equal(text.replace(date, 'DATE'), `Conversation with Tabtitles
DATE
Ann, 健太
Written and translated automatically, so it contains mistakes.

Ann, 12:00
Good morning.
おはようございます。

健太, 12:01
おはよう。
Morning.
`);
});

test('what somebody says within a minute is one paragraph', () => {
  const text = textOf(
    caption('Ann', 'One.', { translation: '一。' }),
    caption('Ann', 'Two.', { translation: '二。', at: NOON + 9000 }),
    caption('Ben', 'Three.', { at: NOON + 10_000 }),
    caption('Ann', 'Four.', { at: NOON + 20_000 }),
    caption('Ann', '五。', { lang: 'ja', translation: 'Five.', at: NOON + 30_000 }),
    caption('Ann', '六。', { lang: 'ja', translation: 'Six.', at: NOON + 90_000 }),
  );
  assert.deepEqual(text.trim().split('\n\n').slice(1), [
    'Ann, 12:00\nOne. Two.\n一。二。',
    'Ben, 12:00\nThree.',
    'Ann, 12:00\nFour.',
    'Ann, 12:00\n五。\nFive.',
    'Ann, 12:01\n六。\nSix.',
  ]);
});

test('a sentence without a translation is not missing among the translated ones', () => {
  const text = textOf(caption('Ann', 'One.', { translation: '一。' }), caption('Ann', 'CS2.'));
  assert.match(text, /One\. CS2\.\n一。CS2\./);
});

test('only the last version of a finished caption counts, where it began', () => {
  const conversation = new Conversation();
  const [ann, ben] = [caption('Ann', 'I thi', { final: false }), caption('Ben', 'Yes.')];
  conversation.add(ann);
  assert.ok(conversation.isEmpty, 'nothing is finished yet');
  conversation.add(ben);
  conversation.add({ ...ann, text: 'I think so.', final: true });
  conversation.add({ ...ann, text: 'I think so.', final: true, translation: 'そう思います。' });
  conversation.add({ ...ann, text: 'I think so.', final: true }); // the server repeats it after an outage
  conversation.add({ ...ann, text: 'I thi', final: false });
  const text = conversation.asText(['en', 'ja'], region);
  assert.deepEqual(text.trim().split('\n\n').slice(1), ['Ann, 12:00\nI think so.\nそう思います。', 'Ben, 12:00\nYes.']);
  conversation.add({ ...ann, text: '', final: true });
  conversation.add({ ...ben, text: '', final: true });
  assert.ok(conversation.isEmpty, 'both were nothing after all');
});

test('the file has a name that sorts well, and an old version of the page may not send the time', async () => {
  const conversation = new Conversation();
  conversation.add(caption('Ann', 'Hello.', { at: undefined }));
  conversation.add(caption('Ann', 'Again.'));
  const file = conversation.asFile(['en', 'ja']);
  assert.match(file.name, /^Tabtitles 2027-01-0[123] \d\d\.\d\d\.txt$/);
  assert.match(await file.text(), /\n\nAnn\nHello\.\n\nAnn, .+\nAgain\.\n$/);
});

test('others at the same microphone have their own paragraphs', () => {
  const text = textOf(
    caption('Ben', 'Shall we go?'),
    caption('Ben', 'Yes.', { name: 'Ben 2', voice: 1 }),
    caption('Ben', 'Then let us go.', { name: 'Ben 2', voice: 1 }),
    caption('Ben', 'Wait.'),
  );
  assert.deepEqual(text.trim().split('\n\n').slice(1), ['Ben, 12:00\nShall we go?', 'Ben 2, 12:00\nYes. Then let us go.', 'Ben, 12:00\nWait.']);
});

test('the small window begins with what was said last', () => {
  const conversation = new Conversation();
  for (const text of ['One.', 'Two.', 'Three.']) conversation.add(caption('Ann', text));
  conversation.add(caption('Ann', 'And', { final: false }));
  assert.deepEqual(conversation.latest(2).map(({ text }) => text), ['Two.', 'Three.'], 'but nothing that is unfinished');
  assert.equal(conversation.latest(20).length, 3);
});

test('what was said before a caption, by anybody', () => {
  const conversation = new Conversation();
  const all = ['One.', 'Two.', 'Three.', 'Four.'].map((text, i) => caption(i % 2 ? 'Ben' : 'Ann', text));
  for (const each of all) conversation.add(each);
  conversation.add(caption('Ben', 'Not finis', { final: false }));
  const before = (each: Caption, most: number) => conversation.before(each.speaker, each.id, most).map(({ text }) => text);
  assert.deepEqual(before(all[3]!, 8), ['One.', 'Two.', 'Three.']);
  assert.deepEqual(before(all[3]!, 2), ['Two.', 'Three.']);
  assert.deepEqual(before(all[0]!, 8), []);
  assert.deepEqual(before(caption('Ann', 'A new one.'), 2), ['Three.', 'Four.'], 'which is not there yet');
});
