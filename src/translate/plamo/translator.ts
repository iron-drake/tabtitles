// Asks PLaMo for translations. It writes them piece by piece, and always takes the most likely one. What was said before stays
// in its mind, so that it only has to read what is new.

import type { InferenceSession, Tensor, TypedTensor } from 'onnxruntime-web/jspi';
import { MOST_POSITIONS, type Shape } from './plan.ts';
import { ENDS, Prompt, type Question, type Said } from './prompt.ts';
import type { Vocabulary } from './vocabulary.ts';
import type { Table } from './weights.ts';

/** What the model has in mind after the words that it has read. */
type State = Record<string, Tensor>;

interface Mind {
  state: State;
  /** So many pieces of words. */
  length: number;
  /** What was said and how it was translated. */
  said: readonly Said[];
}

/** More than this takes too long to read, and too much memory. */
const MOST_IN_MIND = 1024;
/** It reads longer texts in portions, because what it computes in between takes up memory for every piece. */
const AT_ONCE = 128;
/** So many answers are remembered. The last version of a caption is often the same as the one before. */
const REMEMBERED = 50;

export class Translator {
  #Tensor: typeof Tensor;
  #session: InferenceSession;
  #vocabulary: Vocabulary;
  #table: Table;
  #shape: Shape;
  /** One for each direction. */
  #minds = new Map<string, Mind>();
  #remembered = new Map<string, string>();

  constructor({ Tensor: Kind }: { Tensor: typeof Tensor }, session: InferenceSession, vocabulary: Vocabulary, table: Table, shape: Shape) {
    this.#Tensor = Kind;
    this.#session = session;
    this.#vocabulary = vocabulary;
    this.#table = table;
    this.#shape = shape;
  }

  async translate(question: Question): Promise<string> {
    const key = JSON.stringify(question);
    const last = question.before.at(-1);
    let answer = this.#remembered.get(key) ?? (await this.#write(question));
    // Once in a while, it says again what it has said before.
    if (answer === last?.to && question.text !== last.from) answer = await this.#write({ ...question, before: [] });
    this.#remembered.delete(key); // so that it becomes the newest
    this.#remembered.set(key, answer);
    const [oldest] = this.#remembered.keys();
    if (this.#remembered.size > REMEMBERED) this.#remembered.delete(oldest!);
    return answer;
  }

  async #write(question: Question): Promise<string> {
    const prompt = new Prompt(this.#vocabulary, question);
    const asked = prompt.question(question);
    const mind = question.before.length ? await this.#remind(question, prompt) : this.#nothing();
    let next = mind.length ? asked : [...prompt.begin, ...asked];
    const most = Math.min(MOST_POSITIONS, mind.length + 4 * next.length); // or it might never stop
    const written: number[] = [];
    let now = mind;
    while (now.length + next.length < most) {
      const then = await this.#read(now, next, now === mind);
      now = then;
      if (ENDS.includes(then.next)) break;
      written.push(then.next);
      next = [then.next];
    }
    if (now !== mind) release(now);
    return this.#vocabulary.text(written).replace(/\s+/g, ' ').trim();
  }

  /** What was said before. Usually, most of it is still there, and even more than that, which does no harm. */
  async #remind({ from, to, before }: Question, prompt: Prompt): Promise<Mind> {
    const key = `${from}-${to}`;
    const old = this.#minds.get(key) ?? this.#nothing();
    const known = before.findLastIndex((_, i) => isEnd(old.said, before.slice(0, i + 1))) + 1;
    if (known === before.length) return old;
    const lengthOf = (pieces: number[][]) => pieces.reduce((sum, { length }) => sum + length, 0);
    let fresh = before.slice(known).map((said) => prompt.before(said));
    const goesOn = known > 0 && old.length + lengthOf(fresh) <= MOST_IN_MIND;
    if (!goesOn) {
      fresh = [prompt.begin, ...before.map((said) => prompt.before(said))];
      while (lengthOf(fresh) > MOST_IN_MIND) fresh.splice(1, 1);
    }
    const said = goesOn ? [...old.said, ...before.slice(known)] : before;
    const mind = { ...(await this.#read(goesOn ? old : this.#nothing(), fresh.flat())), said };
    if (!goesOn) release(old);
    this.#minds.set(key, mind);
    return mind;
  }

  /** What comes after these pieces, and what it has in mind then. What it had in mind before is gone, unless it should `keep` it. */
  async #read(mind: Mind, pieces: readonly number[], keep = false): Promise<Mind & { next: number }> {
    let now: Mind & { next: number } = { ...mind, next: 0 };
    for (let from = 0; from < pieces.length; from += AT_ONCE) {
      const then = await this.#readPortion(now, pieces.slice(from, from + AT_ONCE));
      if (from > 0 || !keep) release(now);
      now = then;
    }
    return now;
  }

  async #readPortion({ state, length, said }: Mind, pieces: readonly number[]): Promise<Mind & { next: number }> {
    const total = length + pieces.length;
    const number = (value: number) => new this.#Tensor('int32', Int32Array.of(value), [1]);
    const { next, ...results } = await this.#session.run({
      pieces: new this.#Tensor('float32', this.#table.rows(pieces), [1, pieces.length, this.#shape.width]),
      last: number(total - 1),
      total: number(total),
      ...state,
    });
    const after = Object.fromEntries(Object.entries(results).map(([name, tensor]) => [name.replace('present', 'past'), tensor]));
    return { next: Number((next as TypedTensor<'int64'>).data[0]), state: after, length: total, said };
  }

  #nothing(): Mind {
    const { layers, remembered } = this.#shape;
    const names = Array.from({ length: layers }, (_, i) => [`past.${i}.key`, `past.${i}.value`]).flat();
    const empty = () => new this.#Tensor('float32', new Float32Array(), [1, 1, 0, remembered]);
    return { state: Object.fromEntries(names.map((name) => [name, empty()])), length: 0, said: [] };
  }
}

const isSame = (one: Said | undefined, other: Said | undefined) => one?.from === other?.from && one?.to === other?.to;
/** Whether the list ends with these. */
const isEnd = (list: readonly Said[], end: readonly Said[]) =>
  end.length <= list.length && end.every((said, i) => isSame(said, list[list.length - end.length + i]));

/** The memory of a GPU is not tidied up by itself. */
const release = ({ state }: Mind) => Object.values(state).forEach((tensor) => tensor.location === 'gpu-buffer' && tensor.dispose());
