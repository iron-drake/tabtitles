// Asks Cohere's model how likely it finds a text for a sound that it has already heard. That only takes the decoder, and
// it reads a whole text at once, in about the time that it needs to write one word. What it has just written, it knows.

import { DynamicCache, Tensor, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import type { Writer } from './doubts.ts';
import type { Opinion } from './second-look.ts';
import { remembering } from './sounds.ts';

type Model = AutomaticSpeechRecognitionPipeline['model'];
/** What the library offers, but does not mention in its types. */
interface Inside {
  _encode_input(part: 'model', inputs: { input_features: Tensor }, output: 'last_hidden_state'): Promise<Tensor>;
  forward(inputs: { encoder_outputs: Tensor; decoder_input_ids: Tensor; past_key_values: DynamicCache }): Promise<Record<string, Tensor>>;
}

/** Texts that it has read, with what the decoder keeps in mind of them: numbers for every token, in several tensors. */
interface Memory {
  tokens: readonly number[];
  /** Missing on a GPU, where it cannot be used again. */
  state?: Record<string, Tensor>;
  opinion: Opinion;
}

export class CohereReader implements Writer {
  readonly end: number;
  #model: Inside;
  #sound: Tensor;
  /** What stands before the text. */
  #prompt: number[];
  /** What the decoder keeps in mind of the sound. */
  #heard: Record<string, Tensor>;
  #memories: Memory[] = [];
  #written: DynamicCache;

  /** What the encoder makes of a sound. */
  static listen = (model: Model, input_features: Tensor) =>
    (model as unknown as Inside)._encode_input('model', { input_features }, 'last_hidden_state');

  /**
   * `written`: all tokens that the model has written, of which the first ones are the prompt, and what it then had in mind.
   * `scores`: those of all tokens at every step after the prompt.
   */
  constructor(
    { model, tokenizer }: AutomaticSpeechRecognitionPipeline,
    sound: Tensor,
    written: bigint[],
    prompt: number,
    state: DynamicCache,
    scores: readonly Float32Array[],
  ) {
    this.#model = model as unknown as Inside;
    CohereReader.#tokenizer = tokenizer;
    this.end = model.generation_config!.eos_token_id as number;
    this.#sound = sound;
    this.#prompt = written.slice(0, prompt).map(Number);
    this.#written = state;
    this.#heard = Object.fromEntries(entries(state).filter(([name]) => name.includes('.encoder.')));
    // That ends with the token for the end, unless there was no room left for it.
    const tokens = written.slice(prompt, -1).map(Number);
    if (written.at(-1) !== BigInt(this.end) || scores.length !== tokens.length + 1) return;
    const own = Object.fromEntries(entries(state).filter(([name]) => name.includes('.decoder.')));
    this.#memories.push({ tokens, state: isOnCpu(own) ? own : undefined, opinion: opinionOf((position) => scores[position]!) });
  }

  /** There is only one, and the terms are the same in every sentence. */
  static #tokenizer: AutomaticSpeechRecognitionPipeline['tokenizer'];
  static #tokens = remembering((text) => CohereReader.#tokenizer.encode(text, { add_special_tokens: false }));
  tokens = (text: string) => CohereReader.#tokens(text);
  text = (tokens: readonly number[]) => CohereReader.#tokenizer.decode([...tokens], { skip_special_tokens: true }).trim();

  async read(tokens: readonly number[]): Promise<Opinion> {
    // On the CPU, it can go on from a text that begins in the same way. On the GPU, cutting that off would take longer.
    let known: Memory | undefined;
    let same = 0;
    for (const memory of this.#memories) {
      let i = 0;
      while (i < memory.tokens.length && memory.tokens[i] === tokens[i]) i++;
      if (i >= tokens.length) return memory.opinion;
      if (memory.state && i > same) [known, same] = [memory, i];
    }
    const ids = [...(known ? [] : this.#prompt), ...tokens.slice(same)];
    const { logits, ...others } = await this.#model.forward({
      encoder_outputs: this.#sound,
      decoder_input_ids: new Tensor('int64', ids.map(BigInt), [1, ids.length]),
      past_key_values: new DynamicCache({ ...this.#heard, ...this.#before(known, this.#prompt.length + same) }),
    });
    const state = Object.fromEntries(
      Object.entries(others).filter(([name]) => name.includes('.decoder.')).map(([name, tensor]) => [name.replace('present', 'past_key_values'), tensor]),
    );
    const vocabulary = logits!.dims.at(-1)!;
    const scores = logits!.data as Float32Array;
    const first = known ? same + 1 : 1 - this.#prompt.length;
    const later = opinionOf((position) => scores.subarray((position - first) * vocabulary, (position - first + 1) * vocabulary));
    const opinion: Opinion = (position) => (known && position <= same ? known.opinion : later)(position);
    const keeps = isOnCpu(state);
    if (keeps) this.#memories.push({ tokens: [...tokens], state, opinion });
    for (const [name, tensor] of Object.entries(others)) if (!keeps || !name.includes('.decoder.')) release(tensor);
    return opinion;
  }

  /** What the decoder has in mind after the first tokens of a text, or before the first one. */
  #before(memory: Memory | undefined, length: number): Record<string, Tensor> {
    const states = memory?.state ?? Object.fromEntries(entries(this.#written).filter(([name]) => name.includes('.decoder.')));
    return Object.fromEntries(
      Object.entries(states).map(([name, tensor]) => {
        const [batch, heads, , size] = tensor.dims as [number, number, number, number];
        if (!memory) return [name, new Tensor('float32', new Float32Array(), [batch, heads, 0, size])];
        const all = tensor.data as Float32Array;
        const each = all.length / heads;
        const cut = new Float32Array(heads * length * size);
        for (let i = 0; i < heads; i++) cut.set(all.subarray(i * each, i * each + length * size), i * length * size);
        return [name, new Tensor('float32', cut, [batch, heads, length, size])];
      }),
    );
  }

  /** The memory of a GPU is not tidied up by itself. Another reader may still need the sound. */
  dispose(isLast = true): void {
    for (const [, tensor] of entries(this.#written)) release(tensor);
    if (isLast) release(this.#sound);
    this.#memories = [];
  }
}

const entries = (cache: DynamicCache) => Object.entries(cache as unknown as Record<string, Tensor>).filter(([, value]) => value instanceof Tensor);
const isOnCpu = (state: Record<string, Tensor>) => Object.values(state).every(({ location }) => location === 'cpu');
const release = (tensor: Tensor) => {
  if (tensor.location === 'gpu-buffer') tensor.dispose();
};

/** Most positions are never asked about. */
function opinionOf(scoresAt: (position: number) => Float32Array): Opinion {
  const rows = new Map<number, Float32Array>();
  return (position) => {
    const row = rows.get(position) ?? logarithms(scoresAt(position));
    rows.set(position, row);
    return row;
  };
}

/** Scores as log-probabilities. */
function logarithms(scores: Float32Array): Float32Array {
  let best = -Infinity;
  for (const score of scores) if (score > best) best = score;
  let sum = 0;
  for (const score of scores) sum += Math.exp(score - best); // relative to the best, or it would overflow
  const all = best + Math.log(sum);
  return scores.map((score) => score - all);
}
