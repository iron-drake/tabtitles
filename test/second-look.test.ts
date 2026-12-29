import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lookAgain, type Reader } from '../src/speech/second-look.ts';
import { fromKatakana, unlike, wordsOf } from '../src/speech/sounds.ts';
import { parseTerms } from '../src/speech/tinyasr/terms.ts';

test('compares how words sound, not how they are written', () => {
  const near: [string, string][] = [
    ['CS2', 'see ass too'], ['VTB', 'BTB'], ['Kuprianova', 'Cuprianowa'], ['Webhook', 'ウェブフック'], ['CS2', 'シーエスツー'],
    ['server', 'サーバー'], ['ヴェルサーチ', 'ベルサーチ'], ['Müller', 'Muller'],
  ];
  for (const [term, heard] of near) assert.ok(unlike(term, heard) < 0.25, `${term}, ${heard}: ${unlike(term, heard)}`);
  for (const [term, heard] of [['CS2', 'tonight'], ['Kubernetes', 'and'], ['Kubernetes', 'データ']] as const) {
    assert.ok(unlike(term, heard) > 0.5, `${term}, ${heard}: ${unlike(term, heard)}`);
  }
});

test('finds the words of a text, also without spaces', () => {
  const words = (text: string, language: string) => wordsOf(text, language).map(({ from, to }) => text.slice(from, to));
  assert.deepEqual(words("Bernd's at AT&T, d'accord?", 'en'), ['Bernd', 's', 'at', 'AT&T', 'd', 'accord']);
  assert.equal(words('新しいウェブフックです。', 'ja').join(''), '新しいウェブフックです');
  assert.ok(!words('ウェブフック', 'ja').some((word) => /^[ァィゥェォャュョッー]/.test(word)), 'never from the middle of a syllable');
});

test('English terms come back from katakana, and other katakana stays', () => {
  const terms = ['Webhook', 'repository', 'Machine Learning', 'CI', '東京'];
  assert.equal(fromKatakana('新しいウェブフックをリポジトリに入れました。', terms), '新しいWebhookをrepositoryに入れました。');
  assert.equal(fromKatakana('マシンラーニングの本', terms), 'Machine Learningの本');
  assert.equal(fromKatakana('コーヒーをください。テレビを見ます。', terms), 'コーヒーをください。テレビを見ます。');
  assert.equal(fromKatakana('ウェブフック', []), 'ウェブフック');
  assert.equal(fromKatakana('DHCPサーバーとサーバーAPI', ['server']), 'DHCP serverとserver API');
});

/**
 * A model that has written `own`, and knows from the sound what else could be there: how likely a word is after another
 * one. Everything else is hardly possible. Its tokens are words, but rare ones consist of three.
 */
function pretend(own: string, others: Record<string, number>) {
  const known: string[] = [];
  const number = (piece: string) => (known.includes(piece) ? known.indexOf(piece) : known.push(piece) - 1);
  const split = (text: string) => text.match(/[\p{L}\p{N}'-]+|[^\s\p{L}\p{N}]/gu) ?? [];
  const usual = new Set([...split(own), 'Will']);
  const pieces = (word: string) => (usual.has(word) ? [word] : [word, `${word}+`, `${word}++`]);
  const pairs = new Map(split(own).map((word, i, all) => [`${all[i - 1] ?? ''} ${word}`, -0.1]));
  pairs.set(`${split(own).at(-1)} `, -0.1);
  for (const [pair, likely] of Object.entries(others)) pairs.set(pair, likely);
  const likely = (before: string, piece: string) => {
    const word = before.replace(/\++$/, '');
    const isComplete = !word || pieces(word).at(-1) === before;
    return (isComplete ? pairs.get(`${word} ${piece}`) : piece === `${before}+` ? -0.1 : undefined) ?? -20;
  };
  const reader: Reader & { count: number } = {
    count: 0,
    end: number(''),
    tokens: (text) => split(text).flatMap(pieces).map(number),
    async read(tokens) {
      reader.count++;
      return (position) => {
        const before = position ? known[tokens[position - 1]!]! : '';
        return Float32Array.from({ length: 200 }, (_, i) => (known[i] === undefined ? -20 : likely(before, known[i])));
      };
    },
  };
  return reader;
}
const look = (own: string, terms: string, reader: Reader, most?: number) => lookAgain(own, parseTerms(terms), 'en', reader, most);

test('a term replaces words that sound like it, if the model finds that possible', async () => {
  const own = 'Do you play see ass too tonight?';
  assert.equal(await look(own, 'CS2\nDota', pretend(own, { 'play CS2': -7, 'CS2 tonight': -0.3 })), 'Do you play CS2 tonight?');
  assert.equal(await look(own, 'CS2', pretend(own, {})), own, 'the model rules it out');
  assert.equal(await look(own, 'Valorant', pretend(own, { 'play Valorant': -7, 'Valorant tonight': -0.3 })), own, 'it sounds different');
});

test('the model says how many words a term replaces', async () => {
  const own = 'On the line of sight, this is Miriam.';
  const reader = pretend(own, { 'of Adisa': -3, 'Adisa Miriam': -0.2 });
  assert.equal(await look(own, 'Adisa', reader), own, 'too different for a loss of 3');
  const other = 'On the line of add Issa Miriam.';
  assert.equal(await look(other, 'Adisa', pretend(other, { 'of Adisa': -9, 'Adisa Miriam': -0.2 })), 'On the line of Adisa Miriam.');
});

test('a word that the model knows well needs better reasons than a rare name', async () => {
  const own = 'Well, we did.';
  assert.equal(await look(own, 'Will', pretend(own, { ' Will': -6, 'Will ,': -0.1 })), own);
  assert.equal(await look(own, 'Wehl', pretend(own, { ' Wehl': -6, 'Wehl ,': -0.1 })), 'Wehl, we did.');
});

test('what is right already stays as it is, and costs nothing', async () => {
  const own = 'Ask Anna Schmidt, if you will.';
  const reader = pretend(own, {});
  assert.equal(await look(own, 'Anna\nWill', reader), own);
  assert.ok(reader.count <= 2, `${reader.count} times`);
  assert.equal(await look('', 'Anna', reader), '');
  assert.equal(await look(own, '', reader), own);
  assert.equal(await look(own, 'Hanna', reader, 0), own, 'a CPU does not look at drafts again');
});

test('a name from the list stays if the list also has a similar one, unless the model clearly prefers that', async () => {
  const own = 'Thank you, Bernd, for that.';
  const near = { ', Berndt': -9, 'Berndt ,': -0.1 };
  assert.equal(await look(own, 'Berndt', pretend(own, near)), 'Thank you, Berndt, for that.', 'the list only has the other one');
  assert.equal(await look(own, 'Berndt\nBernd', pretend(own, near)), own);
  assert.equal(await look(own, 'Bernd Montag\nBernd', pretend(own, { ', Bernd': -0.1, 'Bernd Montag': -8, 'Montag ,': -0.1 })), own, 'nobody said the rest');
  const both = 'Ask Bernd Sontag, please.';
  assert.equal(await look(both, 'Bernd\nBernd Montag', pretend(both, { 'Bernd Montag': -6, 'Montag ,': -0.1 })), 'Ask Bernd Montag, please.');
  const there = 'Ask Bernd Montag, please.';
  assert.equal(await look(there, 'Bernd Montag', pretend(there, { 'Bernd Bernd': -3 })), there, 'not once more from the middle of it');
});

test('of several terms, the best one wins, and further ones are found as well', async () => {
  const own = 'Thanks to Joan and Nuvaes from Sonai.';
  const others = {
    'to Joao': -1, 'Joao and': -0.1, 'to Johann': -9, 'Johann and': -0.1, 'and Novais': -2, 'Novais from': -0.1, 'from Sonae': -4, 'Sonae .': -0.1,
  };
  assert.equal(await look(own, 'Johann\nJoao\nNovais\nSONAE', pretend(own, others)), 'Thanks to Joao and Novais from SONAE.');
});
