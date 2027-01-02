import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DynamicCache, Tensor, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import { CohereReader } from '../src/speech/cohere-reader.ts';

const [END, VOCABULARY] = [3, 12];
const PROMPT = [1, 2];

/** How likely the pretended model finds every token after another one. */
const scoresAfter = (token: number) => Float32Array.from({ length: VOCABULARY }, (_, next) => -((next - token - 1) ** 2) / 4);

const memory = (kind: string, length: number) => [`past_key_values.0.${kind}.key`, new Tensor('float32', new Float32Array(2 * length), [1, 2, length, 1])] as const;

/** A model that has written these tokens after the prompt. It notes what it has to read. */
function pretend(written: number[], scores = written.map((_, i) => scoresAfter([...PROMPT, ...written][i + 1]!))) {
  const read: number[][] = [];
  const model = {
    generation_config: { eos_token_id: END },
    async forward({ decoder_input_ids, past_key_values }: { decoder_input_ids: Tensor; past_key_values: DynamicCache }) {
      const tokens = [...(decoder_input_ids.data as BigInt64Array)].map(Number);
      read.push(tokens);
      const before = (past_key_values as unknown as Record<string, Tensor>)['past_key_values.0.decoder.key']!.dims[2]!;
      const logits = new Tensor('float32', Float32Array.from(tokens.flatMap((token) => [...scoresAfter(token)])), [1, tokens.length, VOCABULARY]);
      return { logits, 'present.0.decoder.key': memory('decoder', before + tokens.length)[1] };
    },
  };
  const all = [...PROMPT, ...written];
  const state = new DynamicCache(Object.fromEntries([memory('decoder', all.length - 1), memory('encoder', 5)]));
  const tokenizer = { decode: (tokens: number[]) => tokens.map((token) => (token === END ? '' : ` ${token}`)).join('') };
  const pipeline = { model, tokenizer } as unknown as AutomaticSpeechRecognitionPipeline;
  const sound = new Tensor('float32', new Float32Array(5), [1, 5, 1]);
  return { read, reader: new CohereReader(pipeline, sound, all.map(BigInt), PROMPT.length, state, scores) };
}

test('the model need not read again what it has just written', async () => {
  const { read, reader } = pretend([4, 5, 7, END]);
  const opinion = await reader.read([4, 5, 7]);
  assert.deepEqual(read, []);
  const sum = opinion(0).reduce((sum, score) => sum + Math.exp(score), 0);
  assert.ok(Math.abs(sum - 1) < 1e-5, 'these are probabilities');
  assert.equal(opinion(3).indexOf(Math.max(...opinion(3))), 8, 'also of what could have followed');
  await reader.read([4, 5]);
  assert.deepEqual(read, [], 'nor the beginning of it');
});

test('it can say what tokens stand for', () => {
  assert.equal(pretend([4, 5, 7, END]).reader.text([4, 5, END]), '4 5');
});

test('it goes on from a text that begins in the same way', async () => {
  const { read, reader } = pretend([4, 5, 7, END]);
  const opinion = await reader.read([4, 5, 9, 10]);
  assert.deepEqual(read, [[9, 10]]);
  const fresh = pretend([6, END]);
  const again = await fresh.reader.read([4, 5, 9, 10]);
  assert.deepEqual(fresh.read, [[...PROMPT, 4, 5, 9, 10]]);
  for (let i = 0; i <= 4; i++) assert.deepEqual([...opinion(i)], [...again(i)], `position ${i}`);
  await reader.read([4, 5, 9, 10]);
  assert.equal(read.length, 1, 'every text only once');
});

test('if there was no room for the end of the text, it has to be read', async () => {
  const { read, reader } = pretend([4, 5, 7]);
  await reader.read([4, 5, 7]);
  assert.deepEqual(read, [[...PROMPT, 4, 5, 7]]);
});
