import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Language } from '../shared/languages.ts';
import { SAMPLE_RATE, isLong, type Pause } from '../src/speech/segmenter.ts';
import { Sentences, contains, findSeam, type Hear, type Reading } from '../src/speech/sentences.ts';

const SECOND = SAMPLE_RATE;
/** Every word takes this long. */
const WORD = SECOND / 4;

/**
 * Somebody says these words. A number is a pause of so many seconds after the word before. Their audio has the number of
 * the word in every sample.
 */
function speech(...parts: (string | number)[]) {
  const words: string[] = [];
  const pauses: Pause[] = [];
  for (const part of parts) {
    if (typeof part === 'string') words.push(...part.split(' '));
    else pauses.push({ samples: words.length * WORD, quiet: part * SECOND });
  }
  const audio = new Float32Array(words.length * WORD).map((_, i) => Math.floor(i / WORD));
  const heard: string[] = [];
  /** Like the real models, it puts a full stop at the end of everything, but knows better in the middle. */
  const hear: Hear = async (part, draft) => {
    const last = part.at(-1)!;
    const said = words.slice(part[0], last + 1);
    const language: Language = /[ぁ-ん]/.test(said.join('')) ? 'ja' : 'en';
    const text = said.filter((word) => word !== '(cough)').join(' ').replace(/[.,?]?$/, (mark) => (mark === '?' ? '?' : said.length ? '.' : ''));
    heard.push(`${part.length / WORD}${draft ? '' : '!'}`);
    return { text: text === '.' ? '' : text, heard: { language, clear: true } };
  };
  return { audio, pauses, hear, heard };
}

/** Reads it as if they were still talking, up to so many words, or carefully up to a pause. */
async function read(sentences: Sentences, { audio, pauses, hear }: ReturnType<typeof speech>, words: number, draft = true, hurry = false) {
  const shown: string[] = [];
  const part = audio.subarray(0, words * WORD);
  const piece = { audio: part, pauses: pauses.filter(({ samples }) => samples < part.length), draft, hurry };
  const reading = await sentences.read(piece, hear, ({ text }) => shown.push(text));
  return { ...reading, shown };
}
const isCut = ({ until }: Reading) => until !== undefined;

test('somebody who looks for a word finishes the same sentence', async () => {
  const said = speech('I went to the', 1.5, 'station to meet a friend.');
  const sentences = new Sentences();
  assert.equal((await read(sentences, said, 4, false)).text, 'I went to the.', 'nobody can know it yet');
  const { shown, ...reading } = await read(sentences, said, 8);
  assert.deepEqual(shown, ['I went to the station to meet'], 'the new words appear at once');
  assert.ok(!isCut(reading));
  assert.equal(reading.text, 'I went to the station to meet', 'without the last word, which may only be half');
  assert.equal((await read(sentences, said, 9, false)).text, 'I went to the station to meet a friend.');
  assert.deepEqual(said.heard, ['4!', '4', '8', '9!'], 'the language is only checked once');
});

test('a new sentence begins after a full stop', async () => {
  const said = speech('I went to the station.', 1.5, 'My friend was late, as always.');
  const sentences = new Sentences();
  await read(sentences, said, 5, false);
  const reading = await read(sentences, said, 9);
  assert.deepEqual(reading.until, said.pauses[0]);
  assert.equal(reading.text, 'I went to the station.');
  assert.equal(reading.rest?.text, 'My friend was');
});

test('without a text from the time of the pause, it is made later', async () => {
  const said = speech('I went to the station.', 1.5, 'My friend was late.');
  const reading = await read(new Sentences(), said, 9, false);
  assert.ok(isCut(reading));
  assert.equal(reading.text, 'I went to the station.');
  assert.equal(reading.rest?.text, 'My friend was late.');
});

test('after a short pause, the sentence is only finished if the caption gets long', async () => {
  const short = speech('Yes.', 0.5, 'Thank you. See you tomorrow.');
  assert.ok(!isCut(await read(new Sentences(), short, 6, false)));

  const long = speech('This is the first sentence that somebody says in this rather long recording here, friends.', 0.5,
    'And', 0.4, 'this is the second one, which is even longer than the first one and never seems to end.');
  const sentences = new Sentences();
  const reading = await read(sentences, long, 34, false);
  assert.deepEqual(reading.until, long.pauses[0]);
  assert.match(reading.rest!.text, /^And this is the second one/);
  assert.ok(long.pauses.every((pause) => !isLong(pause)));
});

test('the live text of a long sentence only needs what is new', async () => {
  const said = speech('This is a sentence that somebody says without ever finishing it because they always find something', 0.5,
    'that they would also like to say, and then something else, and so on, until everybody is asleep.');
  const sentences = new Sentences();
  await read(sentences, said, 16, false);
  said.heard.length = 0;
  const { text } = await read(sentences, said, 33);
  assert.deepEqual(said.heard, ['17'], 'and not all 33 words');
  assert.match(text, /find something that they would also/, 'no full stop in between');
  const careful = await read(sentences, said, 33, false);
  assert.equal(said.heard.at(-1), '33!', 'but at a pause, everything is heard again');
  assert.ok(!isCut(careful));
});

test('a slow device cuts long sentences at a pause, and does not hear them again', async () => {
  const words = (many: number) => Array(many).fill('word').join(' ');
  const said = speech(words(30), 0.5, words(30));
  const sentences = new Sentences();
  await read(sentences, said, 30, false, true);
  assert.ok(!isCut(await read(sentences, said, 40, false, true)), 'not too early');
  said.heard.length = 0;
  const reading = await read(sentences, said, 60, false, true);
  assert.deepEqual(reading.until, said.pauses[0]);
  assert.equal(reading.text, `${words(30)}.`);
  assert.deepEqual(said.heard, []);
  assert.ok(!isCut(await read(sentences, said, 60, false)), 'other devices can wait for the end of it');
});

test('what is known from a longer text is not heard again', async () => {
  const said = speech('My friend was late.');
  const known = { text: 'my friend was late.', heard: { language: 'en', clear: true } } as const;
  const sentences = new Sentences([said.audio.length, known]);
  assert.deepEqual(await read(sentences, said, 4, false), { ...known, shown: [] });
  assert.deepEqual(said.heard, []);
});

test('if somebody else goes on, their words are not in the same caption, whatever the text looks like', async () => {
  const said = speech('And then we', 0.4, 'no, wait. That is', 0.3, 'not true.');
  const sentences = new Sentences();
  const piece = { audio: said.audio, pauses: said.pauses, draft: false, hurry: false };
  assert.equal((await sentences.read(piece, said.hear, () => {})).text, 'And then we no, wait. That is not true.');
  const reading = await sentences.read({ ...piece, cut: said.pauses[0] }, said.hear, () => {});
  assert.deepEqual([reading.text, reading.until, reading.rest?.text], ['And then we.', said.pauses[0], 'no, wait. That is not true.']);
  const draft = await new Sentences().read({ ...piece, draft: true, cut: said.pauses[0] }, said.hear, () => {});
  assert.equal(draft.rest?.text, 'no, wait. That is not', 'the last word may only be half');
  const noise = speech('And then we', 0.4, '(cough)');
  const last = { audio: noise.audio, pauses: noise.pauses, draft: false, hurry: false, cut: noise.pauses[0] };
  assert.ok(!isCut(await new Sentences().read(last, noise.hear, () => {})), 'a cough is not a sentence by somebody else');
});

test('if they change the language, no sentence gets lost', async () => {
  const said = speech('Thank you very much.', 1, 'ありがとう ございます');
  const forgetful: Hear = async (part, draft) => {
    const all = await said.hear(part, draft);
    return part.length > 4 * WORD ? { text: 'Thank you very much.', heard: { language: 'en', clear: true } } : all;
  };
  const reading = await read(new Sentences(), { ...said, hear: forgetful }, 6, false);
  assert.deepEqual(reading.until, said.pauses[0]);
  assert.equal(reading.rest?.text, 'ありがとう ございます.');
  assert.equal(reading.rest?.heard.language, 'ja');
});

test('while it is not clear which language it is, nothing new is shown', async () => {
  const said = speech('Thank you very much.', 1, 'ありがとう ございます');
  const unsure: Hear = async (part, draft) => {
    const { text, heard } = await said.hear(part, draft);
    return { text, heard: { ...heard, clear: false } };
  };
  const { text, shown, until } = await read(new Sentences(), { ...said, hear: unsure }, 6);
  assert.deepEqual([text, shown, until], ['Thank you very much.', [], undefined]);
});

test('doubts about words stay with them when a sentence is cut off before', async () => {
  const said = speech('I am here.', 0.4, 'We talked about the whether and then went home.');
  /** It is never sure of "whether". */
  const hear: Hear = async (...asked) => {
    const transcript = await said.hear(...asked);
    const from = transcript.text.indexOf('whether');
    return { ...transcript, doubts: asked[1] ? undefined : from < 0 ? [] : [{ from, to: from + 'whether'.length }] };
  };
  const all = said.audio.length;
  const long = Object.assign(new Float32Array(all * 4), { said });
  for (let i = 0; i < long.length; i++) long[i] = said.audio[Math.floor(i / 4)]!; // longer than 8 s
  const pauses = said.pauses.map(({ samples, quiet }) => ({ samples: samples * 4, quiet }));
  const sentences = new Sentences();
  const { until, rest } = await sentences.read({ audio: long, pauses, draft: false, hurry: false }, hear, () => {});
  assert.equal(until?.samples, pauses[0]!.samples);
  assert.equal(rest?.text, 'We talked about the whether and then went home.');
  assert.deepEqual(rest?.doubts?.map(({ from, to }) => rest.text.slice(from, to)), ['whether']);

  const whole = await new Sentences().read({ audio: said.audio, pauses: [], draft: false, hurry: false }, hear, () => {});
  assert.deepEqual(whole.doubts?.map(({ from, to }) => whole.text.slice(from, to)), ['whether']);
  const draft = await new Sentences().read({ audio: said.audio, pauses: [], draft: true, hurry: false }, hear, () => {});
  assert.equal(draft.doubts, undefined, 'the text will change soon');
});

test('a cough does not end a sentence', async () => {
  const said = speech('I went to the', 1, '(cough)', 1, 'station.');
  const sentences = new Sentences();
  await read(sentences, said, 4, false);
  const reading = await read(sentences, said, 5, false);
  assert.ok(!isCut(reading));
  assert.equal(reading.text, 'I went to the.');
  const all = await read(sentences, said, 6, false);
  assert.ok(!isCut(all));
  assert.equal(all.text, 'I went to the station.');
});

test('nothing is cut where a word would be missing from both parts', () => {
  const whole = 'ではお座敷をお願いします。ボリュームに関して教えてください。';
  assert.equal(findSeam(whole, 'ではお座敷をお願いします。', 'に関して教えてください。', 'ja'), undefined);
  const seam = findSeam(whole, 'ではお座敷をお願いします。', 'ボリュームに関して教えてください。', 'ja');
  assert.ok(seam?.isEnd);
  assert.equal(whole.slice(seam.at), 'ボリュームに関して教えてください。');
});

test('it is found where both parts meet, even if they were understood differently', () => {
  const seam = (whole: string, before: string, after: string) => {
    const found = findSeam(whole, before, after, 'en');
    return found && [whole.slice(0, found.at), found.isEnd];
  };
  assert.deepEqual(seam('It is in Paris, I think. We go there.', 'It is in parrots, I think.', 'We go there.'), ['It is in Paris, I think.', true]);
  assert.deepEqual(seam('If I take the, the earliest flight', 'If I take the...', 'The earliest flight.'), ['If I take the,', false]);
  assert.deepEqual(seam('I live at 5 Mr. Smith street', 'I live at 5 Mr.', 'Smith street.'), ['I live at 5 Mr.', true], 'it cannot know this');
  assert.deepEqual(seam('Wait... what is that?', 'Wait...', 'What is that?'), ['Wait...', false]);
  assert.deepEqual(seam('Is it here? “Yes!” Good.', 'Is it here? “Yes!”', 'Good.'), ['Is it here? “Yes!”', true]);
  assert.equal(seam('Yes, it is 310-8926.', 'Yes, it is three one zero.', 'Eight nine two six.'), undefined, 'the same number');
  assert.equal(seam('Good morning.', 'Good morning.', 'Yes.'), undefined, 'the second part is not there');
});

test('the end of a sentence can be followed by quotation marks, and an ellipsis is none', () => {
  const isEnd = (before: string) => findSeam(`${before} Then more.`, before, 'Then more.', 'en')?.isEnd;
  for (const text of ['Thank you.', 'Really?', 'He said "no."', 'Er sagte: „Nein.“', 'So “yes!”']) assert.equal(isEnd(text), true, text);
  for (const text of ['So in college,', 'If you visit the Arctic', "South Korea's Jong...", 'And then…']) assert.equal(isEnd(text), false, text);
});

test('other scripts have other ways to end a sentence', () => {
  const isEnd = (language: Language, before: string, after: string, between = '') =>
    findSeam(before + between + after, before, after, language)?.isEnd;
  assert.equal(isEnd('ja', '早めに予約をしたいと思ってます。', 'お願いします。'), true);
  assert.equal(isEnd('ja', '車が必要になっちゃうので', '台車を借りたいです。', '、'), false);
  assert.equal(isEnd('hi', 'यह पहला वाक्य है।', 'यह दूसरा है।', ' '), true);
  assert.equal(isEnd('ar', 'هل هذا صحيح؟', 'نعم هذا صحيح.', ' '), true);
  assert.equal(isEnd('th', 'สวัสดีครับผมชื่อสมชาย', 'วันนี้อากาศดีมาก', ' '), true, 'Thai only has spaces between sentences');
  assert.equal(isEnd('th', 'สวัสดีครับผมชื่อ', 'สมชายครับวันนี้อากาศดี'), false);
});

test('it is noticed if a model leaves out one of two languages', () => {
  assert.ok(contains('Thank you. はい、どうぞ。', 'Thank you.', 'はい、どうぞ。', 'ja'));
  assert.ok(!contains('はい、どうぞ。', 'Thank you.', 'はい、どうぞ。', 'ja'));
  assert.ok(!contains('Thank you.', 'Thank you.', 'はい、どうぞ。', 'en'));
});
