// Who says what in an utterance, with a pretended voice model.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SAMPLE_RATE, type Pause } from '../src/speech/segmenter.ts';
import { Speakers, VoiceModel } from '../src/speech/speakers.ts';

/** What the model still has to answer. */
let asked: { seconds: number; answer(): void }[] = [];
let fail: () => void;
/** It hears who speaks from the loudness: that is the number of the person, in tenths. */
class PretendedModel {
  onmessage: (message: { data: Float32Array }) => void = () => {};
  onerror: (event: { message: string }) => void = () => {};
  constructor() {
    fail = () => this.onerror({ message: 'no memory' });
  }
  postMessage(audio: Float32Array) {
    const voice = new Float32Array(192);
    voice[Math.round(audio[audio.length >> 1]! * 10)] = 1;
    asked.push({ seconds: audio.length / SAMPLE_RATE, answer: () => this.onmessage({ data: voice }) });
  }
  terminate() {}
}
Object.assign(globalThis, { Worker: PretendedModel });
console.warn = () => {};

/** Different people speak for so many seconds each, with a pause between them. */
function utterance(...parts: [who: number, seconds: number][]) {
  const audio = new Float32Array(parts.reduce((sum, [, seconds]) => sum + seconds, 0) * SAMPLE_RATE);
  const pauses: Pause[] = [];
  let at = 0;
  for (const [who, seconds] of parts) {
    if (at) pauses.push({ samples: at, quiet: SAMPLE_RATE });
    audio.fill(who / 10, at, (at += seconds * SAMPLE_RATE));
  }
  for (let i = 0; i < audio.length; i += 101) audio[i]! += Math.random() / 1000; // no two sentences are the same
  return { audio, pauses };
}
const answerAll = () => asked.splice(0).forEach(({ answer }) => answer());
/** A whole utterance, with everything that the model says about it. */
function say(speakers: Speakers, ...parts: [who: number, seconds: number][]) {
  const said = utterance(...parts);
  speakers.listen(said.audio, said.pauses, true);
  answerAll();
  return said;
}

test('the second voice gets a number, also for what it has said before', () => {
  const speakers = new Speakers(new VoiceModel());
  const changes: [string, number][] = [];
  speakers.onchange = (...change) => changes.push(change);
  const who = (id: string, ...parts: [number, number][]) => {
    const { audio, pauses } = say(speakers, ...parts);
    return speakers.who(audio, pauses, id);
  };
  assert.equal(who('a', [1, 3]), 0);
  assert.equal(who('b', [1, 4]), 0);
  assert.equal(who('c', [2, 3]), 0, 'nobody can be certain yet');
  assert.deepEqual(changes, []);
  assert.equal(who('d', [2, 3]), 1);
  assert.deepEqual(changes, [['c', 1]]);
  assert.deepEqual([who('e', [1, 2]), who('f', [2, 2]), who('g', [3, 3]), who('h', [3, 3])], [0, 1, 0, 2], 'and the third');
});

test('each piece is only heard once while an utterance grows, and a long one not to its end', () => {
  const speakers = new Speakers(new VoiceModel());
  const { audio, pauses } = utterance([1, 3], [1, 9]);
  speakers.listen(audio.subarray(0, 1.5 * SAMPLE_RATE), [], false);
  assert.deepEqual(asked, [], 'it can be anybody');
  speakers.listen(audio.subarray(0, 2.5 * SAMPLE_RATE), [], false);
  speakers.listen(audio.subarray(0, 3 * SAMPLE_RATE), [], true);
  speakers.listen(audio.subarray(0, 4 * SAMPLE_RATE), pauses, false);
  assert.deepEqual(asked.map(({ seconds }) => seconds), [2, 3], 'the first two seconds, and then all of it');
  answerAll();
  speakers.listen(audio, pauses, true);
  speakers.listen(audio, pauses, true);
  assert.deepEqual(asked.splice(0).map(({ seconds }) => seconds), [4]);
});

test('it shows early who is talking now', () => {
  const speakers = new Speakers(new VoiceModel());
  for (const who of [1, 1, 2, 2, 1]) say(speakers, [who, 4]);
  const { audio } = utterance([2, 9]);
  const now = () => speakers.who(audio.subarray(0, 3 * SAMPLE_RATE), []);
  assert.equal(now(), 0, 'whoever has spoken last');
  speakers.listen(audio.subarray(0, 3 * SAMPLE_RATE), [], false);
  answerAll();
  assert.equal(now(), 1);
});

test('somebody else can go on after a pause', () => {
  const speakers = new Speakers(new VoiceModel());
  for (const who of [1, 1, 2, 2]) say(speakers, [who, 4]);
  const change = (...parts: [number, number][]) => {
    const { audio, pauses } = say(speakers, ...parts);
    const pause = speakers.change(audio, pauses);
    return pause && pause.samples / SAMPLE_RATE;
  };
  assert.equal(change([1, 3], [1, 2]), undefined);
  assert.equal(change([1, 3], [2, 2]), 3);
  assert.equal(change([1, 3], [1, 2], [2, 2], [1, 3]), 5, 'the first change');
  assert.equal(change([1, 3], [2, 0.8]), undefined, 'a single word is not enough');
  assert.equal(change([1, 3], [2, 0.8], [2, 3]), 3.8, 'but then it is clear');
});

test('without the model, everything is said by one person', () => {
  const speakers = new Speakers(new VoiceModel());
  say(speakers, [1, 3]);
  const { audio } = utterance([2, 3]);
  speakers.listen(audio, [], true);
  fail();
  assert.equal(speakers.who(audio, []), 0);
  asked = [];
  speakers.listen(utterance([2, 3]).audio, [], true);
  assert.deepEqual(asked, [], 'it does not try again');
});

test('the people at the microphone and those in a tab are not the same, although one model hears them all', () => {
  const model = new VoiceModel();
  const here = new Speakers(model);
  const there = new Speakers(model);
  const sounds = [1, 1, 2, 2].map((who) => utterance([who, 4]));
  for (const { audio, pauses } of sounds) here.listen(audio, pauses, true);
  const [other] = [utterance([2, 4])];
  there.listen(other.audio, other.pauses, true);
  answerAll();
  assert.deepEqual(sounds.map(({ audio, pauses }) => here.who(audio, pauses)), [0, 0, 1, 1]);
  assert.equal(there.who(other.audio, other.pauses), 0, 'the first person in the tab');
});
