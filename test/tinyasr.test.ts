import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { LANGUAGES } from '../shared/languages.ts';
import { planOf } from '../src/speech/plans.ts';
import { isAsExpected } from '../src/speech/tinyasr/expected.ts';

test('both versions of the engine start, and refuse damaged files', async () => {
  for (const name of ['tinyasr', 'tinyasr-relaxed']) {
    const { instance } = await WebAssembly.instantiate(await readFile(new URL(`../src/speech/${name}.wasm`, import.meta.url)));
    const engine = instance.exports as Record<string, (...numbers: number[]) => number> & { memory: WebAssembly.Memory };
    const address = engine.reserve!(100);
    new Uint8Array(engine.memory.buffer, address, 100).fill(7);
    assert.equal(engine.open!(address, 100, 1), 0, name);
    assert.equal(engine.open!(address, 100, 0), 0, name);
    assert.equal(engine.open_detector!(address, 100), 0, name);
    engine.release!(address, 100);
    assert.equal(engine.reserve!(100), address, 'the memory is free again');
  }
});

test('a GPU that calculates wrongly is recognized, whatever the model', () => {
  for (const { name } of LANGUAGES.flatMap((language) => planOf('tiny', [language, language]).packs!)) {
    const [nothing, broken, noise] = [0, NaN, 0.1].map((value) => Float32Array.from({ length: 37_376 }, (_, i) => (i % 2 ? value : -value)));
    for (const heard of [nothing!, broken!, noise!, new Float32Array(100)]) assert.equal(isAsExpected(name, heard), false, name);
  }
});
