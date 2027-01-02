import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Player, asFile, samplesOf } from '../src/playback.ts';

test('a recording becomes a sound file that any browser can play', async () => {
  const bytes = Buffer.from(await asFile(Float32Array.of(0, 0.5, -1, 1.5)).arrayBuffer());
  assert.equal(bytes.length, 44 + 8);
  assert.deepEqual([bytes.toString('latin1', 0, 4), bytes.readUInt32LE(4)], ['RIFF', bytes.length - 8]);
  assert.equal(bytes.toString('latin1', 8, 16), 'WAVEfmt ');
  const [size, kind, channels, rate, perSecond, perSample, bits] = [
    bytes.readUInt32LE(16),
    bytes.readUInt16LE(20),
    bytes.readUInt16LE(22),
    bytes.readUInt32LE(24),
    bytes.readUInt32LE(28),
    bytes.readUInt16LE(32),
    bytes.readUInt16LE(34),
  ];
  assert.deepEqual([size, kind, channels, rate, perSecond, perSample, bits], [16, 1, 1, 16_000, 32_000, 2, 16]);
  assert.deepEqual([bytes.toString('latin1', 36, 40), bytes.readUInt32LE(40)], ['data', 8]);
  assert.deepEqual([44, 46, 48, 50].map((at) => bytes.readInt16LE(at)), [0, 16383, -32767, 32767]);
});

test('and a speech model can hear it again', async () => {
  const sound = Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 7) * 0.8);
  const again = await samplesOf(asFile(sound));
  assert.equal(again.length, sound.length);
  assert.ok(again.every((sample, i) => Math.abs(sample - sound[i]!) < 1e-4));
});

test('the page listens again after every sound, however it ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opened: FakeAudio[] = [];
  class FakeAudio {
    onpause = () => {};
    onended = () => {};
    onerror = () => {};
    src: string;
    started = Promise.withResolvers<void>();
    constructor(src: string) {
      this.src = src;
      opened.push(this);
    }
    play() {
      return this.started.promise;
    }
    pause() {
      this.started.reject(new Error('interrupted'));
      setImmediate(() => this.onpause()); // browsers do not call it at once either
    }
  }
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  let deaf = false;
  const player = new Player((playing) => (deaf = playing));
  const [one, two] = [asFile(new Float32Array(16_000)), asFile(new Float32Array(16_000))];
  const ended: string[] = [];
  const play = (file: Blob, name = '') => void player.play(file).then(() => ended.push(name));

  play(one);
  assert.ok(deaf);
  opened[0]!.onended();
  await settled();
  assert.ok(!deaf);

  play(one, 'one');
  play(two, 'two'); // before the other one has ended
  await settled();
  assert.ok(deaf, 'the second one is still playing');
  assert.deepEqual(ended.splice(0), ['', 'one']);
  play(two); // the same again
  await settled();
  assert.ok(!deaf);
  assert.equal(opened.length, 3, 'which only stops it');

  play(one);
  player.stop();
  await settled();
  assert.ok(!deaf);

  play(one);
  opened.at(-1)!.started.reject(new Error('not allowed'));
  await settled();
  assert.ok(!deaf);

  play(one);
  t.mock.timers.tick(3500); // nothing happens
  await settled();
  assert.ok(!deaf);
});
