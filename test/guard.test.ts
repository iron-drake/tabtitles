import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Tensor } from '@huggingface/transformers';
import { Guard } from '../src/speech/guard.ts';

const END = 9;
const [ENGLISH, GERMAN, FRENCH] = [20, 21, 22] as const;

/** Shows the guard how likely the model finds these languages, and returns the token that is left to choose. */
function name(guard: Guard, likely: Record<number, number>): number {
  const scores = Float32Array.from({ length: 100 }, (_, token) => likely[token] ?? -5);
  const { data } = guard._call([[1n, 2n, 3n]], new Tensor('float32', scores, [1, 100]));
  return [...(data as Float32Array)].indexOf(Math.max(...(data as Float32Array)));
}

/** Shows the guard one step per number, which is how likely the token was that the model chose. */
function watch(probabilities: number[], text = (step: number) => BigInt(step), guard = new Guard(END)) {
  const written = [1n, 2n, 3n, 4n]; // the prompt
  let scores: number[] = [];
  probabilities.forEach((p, step) => {
    const others = new Array<number>(99).fill(Math.log((1 - p) / 99));
    const { data } = guard._call([written], new Tensor('float32', Float32Array.from([Math.log(p), ...others]), [1, 100]));
    scores = [...(data as Float32Array)];
    written.push(text(step));
  });
  return { guard, scores };
}

test('the model can only name one of the two languages of the room', () => {
  const guard = new Guard(END, [ENGLISH, GERMAN]);
  assert.equal(name(guard, { [FRENCH]: 12, [ENGLISH]: 3, [GERMAN]: 7 }), GERMAN);
  assert.equal(guard.lead, -4);
  assert.equal(guard.invented, false, 'however unsure it is of the language');
  const again = new Guard(END, [ENGLISH, GERMAN], 2);
  assert.equal(name(again, { [ENGLISH]: 6, [GERMAN]: 7 }), ENGLISH, 'they spoke English before');
  assert.equal(again.lead, 1);
  assert.equal(name(new Guard(END, [ENGLISH, GERMAN], 2), { [ENGLISH]: 3, [GERMAN]: 7 }), GERMAN, 'but not any more');
});

test('text that the model was only guessing at is recognised as invented', () => {
  for (const isNamed of [true, false]) {
    const guard = isNamed ? new Guard(END, [ENGLISH, GERMAN]) : new Guard(END);
    if (isNamed) name(guard, { [ENGLISH]: 9 });
    assert.equal(watch([0.6, 0.6, 0.7], undefined, guard).guard.invented, true, 'whether it names the language or not');
  }
  assert.equal(watch([0.9, 0.8, 0.95, 0.8]).guard.invented, false, 'sure');
  assert.equal(watch([0.15, 0.95, 0.95, 0.95, 0.95, 0.95]).guard.invented, false, 'an unusual first word');
  assert.equal(watch([0.6, 0.6, 0.7]).guard.invented, true, 'not quite sure, all along');
});

test('the scores of every step are kept, except those for the language', () => {
  const guard = new Guard(END, [ENGLISH, GERMAN]);
  name(guard, { [ENGLISH]: 9 });
  assert.equal(guard.scores.length, 0);
  watch([0.9, 0.8], undefined, guard);
  assert.deepEqual(guard.scores.map((scores) => Math.exp(scores[0]!).toFixed(1)), ['0.9', '0.8']);
});

test('endless repetition is ended', () => {
  const again = () => 7n;
  const { guard, scores } = watch([0.05, ...new Array<number>(14).fill(0.99)], again);
  assert.equal(scores.indexOf(Math.max(...scores)), END, 'only the end of the text can follow');
  assert.equal(guard.invented, true);
  assert.equal(watch(new Array(15).fill(0.9), again).guard.invented, false, 'said clearly from the start');
});
