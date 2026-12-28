import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTelephone } from '../src/speech/telephone.ts';

/** Three seconds of a voice with these tones, by frequency and loudness. */
function voice(tones: [number, number][]): Float32Array {
  let seed = 1;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) / 30_000; // of a 16-bit recording
  return Float32Array.from({ length: 48_000 }, (_, i) =>
    tones.reduce((sum, [frequency, loudness]) => sum + loudness * Math.sin((2 * Math.PI * frequency * i) / 16_000), noise()),
  );
}

test('telephone quality lacks everything above 4 kHz, even the little that a deep voice has there', () => {
  const vowels: [number, number][] = [[520, 0.2], [1010, 0.1], [2480, 0.03], [3300, 0.02]];
  assert.ok(isTelephone(voice(vowels)));
  assert.ok(!isTelephone(voice([...vowels, [5030, 0.003]])));
  assert.ok(!isTelephone(new Float32Array(48_000)), 'silence is something else');
});
