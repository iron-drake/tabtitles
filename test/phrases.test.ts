import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sentencesIn, withPhrases } from '../src/translate/phrases.ts';

/** What the translator gets is between angle brackets. */
const toJapanese = withPhrases('en', 'ja', async (text) => `<${text}>`);
const toEnglish = withPhrases('ja', 'en', async (text) => `<${text}>`);

test('short replies have their own translations', async () => {
  assert.equal(await toJapanese('I see.'), 'なるほど。');
  assert.equal(await toJapanese('Yep.'), 'はい。');
  assert.equal(await toJapanese('How are you?'), 'お元気ですか？');
  assert.equal(await toEnglish('かしこまりました。'), 'Certainly.');
  assert.equal(await toEnglish('お世話になっております。'), 'Hello, and thank you as always.');
});

test('it does not matter how they are written', async () => {
  const same = async (translate: typeof toJapanese, texts: string[], translation: string) => {
    for (const text of texts) assert.equal(await translate(text), translation, text);
  };
  await same(toJapanese, ['Alright.', 'all right', 'All right!', 'ALL RIGHT...'], 'わかりました。');
  await same(toJapanese, ['I’m good, thanks.', "I'm good thanks", 'I am good, thanks!'], 'おかげさまで、元気です。');
  await same(toEnglish, ['よろしくお願いします。', '宜しくお願い致します'], 'Thank you very much.');
  await same(toEnglish, ['聞こえてますか？', '聞こえていますか？', '聞こえていますか'], 'Can you hear me?');
});

test('a question is not the same as an answer', async () => {
  assert.equal(await toJapanese('Sorry?'), 'すみません、もう一度お願いします。');
  assert.equal(await toJapanese('Sorry.'), 'すみません。');
  assert.equal(await toEnglish('そうですか？'), 'Really?');
  assert.equal(await toEnglish('そうですか。'), 'I see.');
  assert.equal(await toJapanese('Good?'), '<Good?>');
});

test('people say several of them in a row', async () => {
  assert.equal(await toJapanese('Oh, sorry, go ahead.'), 'ああ、すみません。どうぞ。');
  assert.equal(await toJapanese('Oh okay.'), 'ああ、わかりました。');
  assert.equal(await toJapanese('Yeah, yeah, yeah.'), 'はい。');
  assert.equal(await toJapanese("All right everyone, let's get started."), 'それでは皆さん、始めましょう。');
  assert.equal(await toJapanese('I see. Right. Thank you, everyone.'), 'なるほど。そうですね。皆さん、ありがとうございます。');
  assert.equal(await toEnglish('はい、大丈夫です。'), "Yes, that's okay.");
  assert.equal(await toEnglish('はいわかりました。では、失礼します。'), 'Yes, okay. Goodbye.');
  assert.equal(await toEnglish('すみません、聞こえませんでした。'), "Sorry, I couldn't hear that.");
});

test('the translator gets the rest of a sentence', async () => {
  assert.equal(await toJapanese('I see, so the disk is full.'), 'なるほど。<So the disk is full.>');
  assert.equal(await toJapanese("It's 3.5 percent. I see. And then? What a day."),
    "<It's 3.5 percent.>なるほど。<And then? What a day.>");
  assert.equal(await toJapanese('Hi Alex, how are you?'), '<Hi Alex.>お元気ですか？');
  assert.equal(await toEnglish('お疲れ様です、ベンです。'), 'Hello. <ベンです。>');
});

test('but it gets everything that belongs together', async () => {
  for (const text of [
    'I see what you mean.', 'I see no problem here.', 'So good.', 'Well, I think we should wait.',
    'Yeah, we can do that.', 'Hi, this is Sam.', 'Thanks, Ben.', 'Absolutely Mr. Brown.', 'No. 5 is ready.',
    'Okay, 5.', 'Hopefully, it works.',
  ]) assert.equal(await toJapanese(text), `<${text}>`);
  for (const text of ['そうですね、来週の方がいいと思います。', 'こんばんは、荒木さん。', 'お疲れ様です、田中さん。', 'いやですね。', 'もしもし、山田です。']) {
    assert.equal(await toEnglish(text), `<${text}>`);
  }
});

test('an empty translation stays empty, and other languages only have the translator', async () => {
  assert.equal(await withPhrases('en', 'ja', async () => '')('Something else.'), '');
  assert.equal(await withPhrases('en', 'de', async (text) => `<${text}>`)('I see.'), '<I see.>');
});

test('a sentence does not end after every dot', () => {
  const sentences = (text: string) => sentencesIn(text).map((sentence) => sentence.trim());
  assert.deepEqual(sentences('I met Mr. Brown. He is fine! Is it 3.5 percent? Yes'), ['I met Mr. Brown.', 'He is fine!', 'Is it 3.5 percent?', 'Yes']);
  assert.deepEqual(sentences('At 3 p.m. Tokyo time. See you.'), ['At 3 p.m. Tokyo time.', 'See you.']);
  assert.deepEqual(sentences('Well... maybe. Wait'), ['Well... maybe.', 'Wait']);
  assert.deepEqual(sentences('はい。3時です！では、また'), ['はい。', '3時です！', 'では、また']);
  assert.deepEqual(sentences(''), []);
});
