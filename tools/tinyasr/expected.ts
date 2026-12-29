// Makes src/speech/tinyasr/expected.ts, which tells a worker whether a GPU calculates correctly:
//   node tools/tinyasr/expected.ts <folder with all of TinyASR's models, unpacked>

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LANGUAGES } from '../../shared/languages.ts';
import { planOf } from '../../src/speech/plans.ts';
import { Engine } from '../../src/speech/tinyasr/engine.ts';
import { readModel } from '../../src/speech/tinyasr/tzf.ts';

const speech = join(import.meta.dirname, '../../src/speech');
const [folder = ''] = process.argv.slice(2);
const STEP = 607;

const names = new Set(LANGUAGES.flatMap((language) => planOf('tiny', [language, language]).packs!.map(({ name }) => name)));
const wav = readFileSync(join(speech, 'self-test.wav'));
const clip = Float32Array.from(new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length)), (sample) => sample / 32768);
const program = readFileSync(join(speech, 'tinyasr-relaxed.wasm'));
const lines: string[] = [];
for (const name of names) {
  const file = new Uint8Array(readFileSync(join(folder, `${name}.tzf`)));
  const model = new Engine((await WebAssembly.instantiate(program)).instance).open(file, true);
  model.features(clip);
  const heard = model.encode(readModel(file).texts.get('lang.0')!);
  const kept = Array.from(heard.filter((_, i) => i % STEP === 0), (value) => String(Number(value.toPrecision(3))));
  const rows = kept.reduce<string[][]>((rows, value) => {
    if (rows.at(-1)!.join(' ').length + value.length > 114) rows.push([]);
    rows.at(-1)!.push(value);
    return rows;
  }, [[]]);
  lines.push(`  '${name}': \`\n${rows.map((row) => `    ${row.join(' ')}`).join('\n')}\`,`);
  console.log(name, heard.length, 'numbers,', kept.length, 'kept');
}
writeFileSync(join(speech, 'tinyasr/expected.ts'), `// What the models hear in self-test.wav, calculated on the CPU, to find out whether a GPU calculates correctly. Some drivers
// do not, without a word. Made by tools/tinyasr/expected.ts.

/** Of the encoder's result, only every so many numbers are kept. */
const STEP = ${STEP};
/** The CPU rounds more than a GPU, so they are never the same: 1 to 3 % apart is usual. */
const TOLERANCE = 0.1;

const EXPECTED: Readonly<Record<string, string>> = {
${lines.join('\n')}
};

/** \`heard\`: what the encoder of this model made of the clip, in the first of its languages. */
export function isAsExpected(name: string, heard: Float32Array): boolean {
  const expected = EXPECTED[name]!.trim().split(/\\s+/).map(Number);
  const found = heard.filter((_, i) => i % STEP === 0);
  if (found.length !== expected.length) return false;
  const size = (values: readonly number[]) => Math.hypot(...values);
  return size(expected.map((value, i) => value - found[i]!)) < TOLERANCE * size(expected); // also false if there is a NaN
}
`);
