// Watches Cohere's model write. If it names the language first, this only leaves it the two of the room. Then this notes
// how likely it found every token, and how sure it is. It always writes something: given a cough or a closing door, for
// example "Yeah.".

import { LogitsProcessor, type Tensor } from '@huggingface/transformers';
import { isLooping } from './clean-text.ts';

/**
 * A text that it is less sure of on average, as a log-probability, is probably made up. It is so sure of real speech,
 * even with an accent, over a telephone or across a table, that of 750 recordings only 18 were below this, with hardly a
 * right word in them. So were 3 in 10 of its captions for coughs, laughter and the like.
 */
const LIMIT = -0.4;

export class Guard extends LogitsProcessor {
  /** By how much the first language is more likely than the second one, if it names them. */
  lead: number;
  /** For every step after that, the scores of all tokens, as the model gave them. */
  readonly scores: Float32Array[] = [];
  #endOfText: number;
  #languages: readonly [number, number] | undefined;
  /** Log-probability of each token it chose: 0 is certain, below -2 is a guess. */
  #sureness: number[] = [];
  /** It was stopped because it kept repeating itself. */
  #looping = false;
  #startedAt = 0;
  #steps = 0;
  /** How long it takes to choose one token, in milliseconds. */
  pace = 0;

  /** With the tokens for the end and, if it names one, for the two languages. `lead` already speaks for the first one. */
  constructor(endOfText: number, languages?: readonly [number, number], lead = 0) {
    super();
    this.#endOfText = endOfText;
    this.#languages = languages;
    this.lead = lead;
  }

  /** Whether the text is probably made up. */
  get invented(): boolean {
    const [first = 0] = this.#sureness;
    const mean = this.#sureness.reduce((sum, value) => sum + value, 0) / Math.max(1, this.#sureness.length);
    return mean < LIMIT || (first < -2 && this.#looping);
  }

  /** Called before each token is chosen, with a score for every token in the vocabulary. */
  override _call([written]: bigint[][], candidates: Tensor): Tensor {
    const scores = candidates.data as Float32Array;
    // The first one takes longer, because the model also reads the whole sound then.
    if (this.#steps) this.pace = (performance.now() - this.#startedAt) / this.#steps;
    else this.#startedAt = performance.now();
    if (!this.#steps++ && this.#languages) {
      const [one, other] = this.#languages;
      this.lead += scores[one]! - scores[other]!;
      scores.fill(-Infinity);
      scores[this.lead < 0 ? other : one] = 0;
      return candidates;
    }
    this.scores.push(scores);
    if (isLooping(written!)) {
      this.#looping = true;
      scores.fill(-Infinity);
      scores[this.#endOfText] = 0;
    } else {
      this.#sureness.push(ofMostLikely(scores)); // which is always chosen
    }
    return candidates;
  }
}

/** The log-probability of the token with the highest score. */
function ofMostLikely(scores: Float32Array): number {
  let best = -Infinity;
  for (const score of scores) if (score > best) best = score;
  let sum = 0;
  for (const score of scores) sum += Math.exp(score - best); // relative to the best, or it would overflow
  return -Math.log(sum);
}
