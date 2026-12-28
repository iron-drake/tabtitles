import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Tensor } from '@huggingface/transformers';
import { Guard } from '../src/speech/guard.ts';

const END = 9;

/** Shows the guard one step per number, which is how likely the token was that the model chose. */
function watch(probabilities: number[], text = (step: number) => BigInt(step)): { guard: Guard; scores: number[] } {
  const guard = new Guard(END);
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

test('text that the model was only guessing at is recognised as invented', () => {
  assert.equal(watch([0.9, 0.8, 0.95, 0.8]).guard.invented, false, 'sure');
  assert.equal(watch([0.15, 0.95, 0.95, 0.95, 0.95, 0.95]).guard.invented, false, 'an unusual first word');
  assert.equal(watch([0.6, 0.6, 0.7]).guard.invented, true, 'not quite sure, all along');
});

test('endless repetition is ended', () => {
  const again = () => 7n;
  const { guard, scores } = watch([0.05, ...new Array<number>(14).fill(0.99)], again);
  assert.equal(scores.indexOf(Math.max(...scores)), END, 'only the end of the text can follow');
  assert.equal(guard.invented, true);
  assert.equal(watch(new Array(15).fill(0.9), again).guard.invented, false, 'said clearly from the start');
});
