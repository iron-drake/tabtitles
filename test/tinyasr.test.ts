import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('both versions of the engine start, and refuse damaged files', async () => {
  for (const name of ['tinyasr', 'tinyasr-relaxed']) {
    const { instance } = await WebAssembly.instantiate(await readFile(new URL(`../src/speech/${name}.wasm`, import.meta.url)));
    const engine = instance.exports as Record<string, (...numbers: number[]) => number> & { memory: WebAssembly.Memory };
    const address = engine.reserve!(100);
    new Uint8Array(engine.memory.buffer, address, 100).fill(7);
    assert.equal(engine.open_recognizer!(address, 100), 0, name);
    assert.equal(engine.open_detector!(address, 100), 0, name);
    engine.release!(address, 100);
    assert.equal(engine.reserve!(100), address, 'the memory is free again');
  }
});
