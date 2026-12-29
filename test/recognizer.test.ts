// Where Cohere's decoder runs, with pretended workers.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { planOf } from '../src/speech/plans.ts';
import { Recognizer } from '../src/speech/recognizer.ts';
import type { AsrRequest, AsrResponse } from '../src/speech/serve.ts';
import { Unreachable } from '../src/steady-fetch.ts';

const storage = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
};
const navigator = { userAgent: 'Browser 1' };
Object.defineProperty(globalThis, 'navigator', { value: navigator });
console.warn = () => {};

/** What a worker does with its decoder there: its pace, or an error. */
let answers: { gpu: number | AsrResponse; cpu: number | AsrResponse };
let workers: PretendedWorker[] = [];

class PretendedWorker {
  decoder = '';
  running = true;
  onmessage: (message: { data: AsrResponse }) => void = () => {};
  constructor() {
    workers.push(this);
  }
  postMessage(request: AsrRequest) {
    assert.ok(request.type === 'load');
    this.decoder = request.decoderOnCpu ? 'cpu' : 'gpu';
    const answer = answers[this.decoder as 'gpu' | 'cpu'];
    const data: AsrResponse = typeof answer === 'number' ? { type: 'ready', milliseconds: answer * 10, pace: answer } : answer;
    setTimeout(() => this.running && this.onmessage({ data }), 1);
  }
  terminate() {
    this.running = false;
  }
}
Object.assign(globalThis, { Worker: PretendedWorker, localStorage });

const GPU = planOf('nanoGpu', ['en', 'ja']);
const broken = { type: 'error', message: 'it heard nonsense' } as const;

beforeEach(() => {
  storage.clear();
  workers = [];
  navigator.userAgent = 'Browser 1';
});

/** Loads the model, and returns where it tried the decoder. The last one is in use. */
async function load(plan = GPU): Promise<string[]> {
  workers = [];
  const recognizer = new Recognizer(plan, () => {});
  await recognizer.ready;
  assert.deepEqual(workers.map(({ running }) => running), workers.map((_, i) => i === workers.length - 1));
  assert.equal(recognizer.milliseconds, (answers[workers.at(-1)!.decoder as 'gpu' | 'cpu'] as number) * 10);
  return workers.map(({ decoder }) => decoder);
}

test('a GPU that is quick enough does everything', async () => {
  answers = { gpu: 23, cpu: 20 };
  assert.deepEqual(await load(), ['gpu']);
  assert.deepEqual(await load(), ['gpu']);
  assert.deepEqual(await load(planOf('nanoCpu', ['en', 'ja'])), ['cpu'], 'without a GPU');
});

test('a slow GPU is compared with the CPU once, and from then on the faster one writes', async () => {
  answers = { gpu: 198, cpu: 31 };
  assert.deepEqual(await load(), ['gpu', 'cpu']);
  assert.deepEqual(await load(), ['cpu']);
  navigator.userAgent = 'Browser 2 (new)';
  answers.gpu = 23;
  assert.deepEqual(await load(), ['gpu'], 'an update can change it');

  answers = { gpu: 70, cpu: 110 };
  assert.deepEqual(await load(), ['gpu', 'cpu']);
  assert.deepEqual(await load(), ['gpu'], 'both are slow, but the CPU even more');
  answers.gpu = broken;
  assert.deepEqual(await load(), ['gpu', 'cpu'], 'it has stopped working');
  assert.deepEqual(await load(), ['cpu']);
});

test('if the decoder does not work on the GPU, the CPU does it', async () => {
  answers = { gpu: broken, cpu: 31 };
  assert.deepEqual(await load(), ['gpu', 'cpu']);
  assert.deepEqual(await load(), ['cpu']);

  storage.clear();
  answers = { gpu: broken, cpu: broken };
  await assert.rejects(load(), /nonsense/);
  assert.ok(workers.every(({ running }) => !running));
  assert.equal(storage.size, 0, 'it was not the fault of the decoder');
});

test('a second attempt makes no sense without a connection, nor for somebody who left', async () => {
  answers = { gpu: { type: 'error', message: 'offline', unreachable: true }, cpu: 31 };
  await assert.rejects(load(), Unreachable);
  assert.equal(workers.length, 1);

  answers = { gpu: broken, cpu: 31 };
  workers = [];
  const recognizer = new Recognizer(GPU, () => {});
  recognizer.close();
  await assert.rejects(recognizer.ready, /closed/);
  assert.equal(workers.length, 1);
});
