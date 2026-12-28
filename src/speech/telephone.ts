// Many Bluetooth headphones switch to telephone quality as soon as their microphone is on. Captions get worse
// then, and people blame the model.

import { SAMPLE_RATE } from './segmenter.ts';

const WINDOW = 512;
/** Or loud low tones would leak into the high ones. */
const FADE = Float32Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW));
const LOW = [500, 1000, 1500, 2000, 2500, 3000];
/** Telephones cut off everything above 3400 Hz. */
const HIGH = [4500, 5000, 5500, 6000, 6500, 7000];
/** In 460 ordinary recordings, the high tones had at least 4 times this share, and in 100 of telephone quality at most a 50th. */
const NOTHING = 1e-5;

/** Whether a few seconds of speech lack all the high tones. "s" and "t" are mostly made of them. */
export const isTelephone = (samples: Float32Array) => power(samples, HIGH) < power(samples, LOW) * NOTHING;

/** How strong these tones are, by the Goertzel algorithm, which does not need the complete spectrum. */
function power(samples: Float32Array, frequencies: readonly number[]): number {
  let sum = 0;
  for (const frequency of frequencies) {
    const step = 2 * Math.cos((2 * Math.PI * frequency) / SAMPLE_RATE);
    for (let start = 0; start + WINDOW <= samples.length; start += WINDOW) {
      let last = 0;
      let beforeLast = 0;
      for (let i = 0; i < WINDOW; i++) {
        const next = samples[start + i]! * FADE[i]! + step * last - beforeLast;
        beforeLast = last;
        last = next;
      }
      sum += last * last + beforeLast * beforeLast - step * last * beforeLast;
    }
  }
  return sum;
}
