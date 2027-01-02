import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Voices } from '../src/speech/voices.ts';

let seed = 1;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const noise = () => Array.from({ length: 192 }, () => Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random()));
const unit = (values: number[]) => {
  const size = Math.hypot(...values);
  return Float32Array.from(values, (value) => value / size);
};

/** Somebody whose voice sounds a little different each time, and the less they say, the more. */
function person(like?: Float32Array, alike = 0) {
  const own = noise();
  const voice = unit([...unit(own)].map((value, i) => value * Math.sqrt(1 - alike ** 2) + (like?.[i] ?? 0) * alike));
  const say = (seconds: number) => {
    const other = unit(noise());
    const clear = 0.97 * Math.sqrt(seconds / (seconds + 1.15));
    return [unit([...voice].map((value, i) => value * clear + other[i]! * Math.sqrt(1 - clear ** 2))), seconds] as const;
  };
  return { voice, say };
}

test('somebody who is alone stays one person, however long or short their sentences are', () => {
  const [voices, ben] = [new Voices(), person()];
  const pieces = Array.from({ length: 120 }, (_, i) => voices.add(...ben.say([0.4, 1, 2, 5, 1.6][i % 5]!)));
  assert.ok(pieces.every((piece) => voices.who(piece) === 0));
});

test('another person gets a number, and keeps it', () => {
  const [voices, ben, ann] = [new Voices(), person(), person()];
  const first = [3, 2, 4].map((seconds) => voices.add(...ben.say(seconds)));
  const one = voices.add(...ann.say(3));
  assert.equal(voices.who(one), 0, 'anything can sound strange once');
  const two = voices.add(...ann.say(2));
  assert.deepEqual([one, two].map((piece) => voices.who(piece)), [1, 1], 'now it is clear, also for the sentence before');
  const later = [ben, ann, ben, ann, ann].map((who) => voices.add(...who.say(2.5)));
  assert.deepEqual([...first, ...later].map((piece) => voices.who(piece)), [0, 0, 0, 0, 1, 0, 1, 1]);
  assert.deepEqual([voices.guess(...ann.say(2)), voices.guess(...ben.say(2))], [1, 0]);
});

test('the first person stays the first, however much the others talk', () => {
  const [voices, ben, ann, tom] = [new Voices(), person(), person(), person()];
  const first = [3, 2].map((seconds) => voices.add(...ben.say(seconds)));
  const second = [9, 12, 8].map((seconds) => voices.add(...ann.say(seconds)));
  const third = [15, 20].map((seconds) => voices.add(...tom.say(seconds)));
  assert.deepEqual([...first, ...second, ...third].map((piece) => voices.who(piece)), [0, 0, 1, 1, 1, 2, 2]);
});

test('similar voices are told apart, and a few words go to the voice that is nearest', () => {
  const [voices, ben] = [new Voices(), person()];
  const brother = person(ben.voice, 0.45);
  const said = Array.from({ length: 60 }, (_, i) => ({ isBen: i % 3 > 0, piece: voices.add(...(i % 3 ? ben : brother).say(i % 4 ? 2.5 : 0.8)) }));
  const wrong = said.filter(({ isBen, piece }) => (voices.who(piece) === voices.who(said[1]!.piece)) !== isBen);
  assert.ok(wrong.length <= 2, `${wrong.length} of ${said.length} are wrong`);
  const clear = said.filter(({ piece }, i) => i % 4 && voices.lead(piece) > 0.15);
  assert.ok(clear.length > 40, 'for most sentences, there is no doubt');
});

test('if the first words say little about a voice, they do not become a person of their own', () => {
  const [voices, ben] = [new Voices(), person()];
  const cough = person();
  voices.add(...cough.say(1.6));
  const pieces = Array.from({ length: 20 }, () => voices.add(...ben.say(3)));
  assert.ok(pieces.every((piece) => voices.who(piece) === 0));
});

test('a long evening takes no more time for each sentence, and the numbers stay', () => {
  const [voices, ben, ann] = [new Voices(), person(), person()];
  const said = Array.from({ length: 260 }, (_, i) => voices.add(...(i % 5 ? ben : ann).say(2 + (i % 3))));
  const ann2 = voices.who(said[5]!);
  assert.ok(said.every((piece, i) => voices.who(piece) === (i % 5 ? 1 - ann2 : ann2)));
  const before = performance.now();
  for (let i = 0; i < 10; i++) voices.add(...ben.say(3));
  assert.ok((performance.now() - before) / 10 < 60, `${(performance.now() - before) / 10} ms`);
});
