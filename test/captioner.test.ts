// From what the voice detector hears to captions, with a pretended detector, speech model and microphone.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { Captioner as Captioner_ } from '../src/speech/captioner.ts';
import type { Span } from '../src/speech/changes.ts';
import { SAMPLE_RATE, type Cut, type Pause, type SegmentEvent } from '../src/speech/segmenter.ts';
import type { AsrRequest, AsrResponse } from '../src/speech/serve.ts';
import { Speakers } from '../src/speech/speakers.ts';

// Vite turns these into the address of a file.
registerHooks({
  resolve: (name, context, next) =>
    /\?(worker&)?url$/.test(name) ? { url: 'data:text/javascript,export default "file"', shortCircuit: true } : next(name, context),
});

/** What the model was asked to transcribe, how many seconds, and how to answer it. */
let asked: { seconds: number; answer(text: string, doubts?: Span[]): Promise<void> } | undefined;
/** What the model was asked about a doubt, and what it answers. */
let reconsidered: { audio: Float32Array; text: string } | undefined;
let options: AsrResponse;
let detector: { send(event: SegmentEvent): void; cuts: Cut[] };
/** What the voice model still has to answer. */
let heard: (() => void)[] = [];

/** Also while a test has stopped the clock. */
const { setTimeout: realTimeout } = globalThis;

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

class PretendedWorker {
  onmessage: (message: { data: AsrResponse | string }) => void = () => {};
  constructor(_: URL, { name }: { name: string }) {
    if (name === 'voice-detector') queueMicrotask(() => this.onmessage({ data: 'ready' }));
  }
  postMessage(message: AsrRequest | MessagePort | Float32Array) {
    if (message instanceof Float32Array) {
      const voice = new Float32Array(192);
      voice[Math.round(message[message.length >> 1]!)] = 1; // the number of the person is in every sample
      heard.push(() => this.onmessage({ data: voice as never }));
    } else if (!('type' in message)) {
      const cuts: Cut[] = [];
      message.onmessage = ({ data }) => data && 'samples' in data && cuts.push(data);
      detector = { cuts, send: (event) => message.postMessage(event) };
    } else if (message.type === 'load') {
      queueMicrotask(() => this.onmessage({ data: { type: 'ready', milliseconds: 100, pace: 1 } }));
    } else if (message.type === 'reconsider') {
      reconsidered = message;
      queueMicrotask(() => this.onmessage({ data: options }));
    } else {
      asked = {
        seconds: message.audio.length / SAMPLE_RATE,
        answer: async (text, doubts) => {
          asked = undefined;
          this.onmessage({ data: { type: 'text', text, doubts, heard: { language: 'en', clear: true } } });
          await settle();
        },
      };
    }
  }
  terminate() {}
}

const track = { stop() {}, getSettings: () => ({ deviceId: 'one', channelCount: 1 }) };
const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
const storage = { getItem: () => null, setItem() {}, removeItem() {} };
for (const [name, value] of Object.entries({
  navigator: { userAgent: 'Pretended', mediaDevices: { getUserMedia: async () => stream } },
  isSecureContext: true,
  localStorage: storage,
  sessionStorage: storage,
  document: { addEventListener() {} },
  fetch: async () => new Response('file'),
  Worker: PretendedWorker,
  AudioContext: class {
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource = () => ({ connect() {} });
    resume = async () => {};
    close = async () => {};
  },
  AudioWorkletNode: class {
    port = {};
  },
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { Captioner } = (await import('../src/speech/captioner.ts')) as { Captioner: typeof Captioner_ };

/** Turns the microphone on. The captions are there in the order in which they appeared, and unfinished ones end with "…". */
async function listen(speakers?: Speakers) {
  const shown = new Map<string, string>();
  const finished = new Set<string>();
  const sounds: number[] = [];
  const doubts: (readonly Span[])[] = [];
  const captioner = new Captioner({ status() {}, level() {} });
  void captioner.start({
    pair: ['en', 'ja'],
    wish: { model: 'tiny', gpu: false },
    speakers,
    terms: () => '',
    names: () => [],
    onSound(_, audio, doubtful) {
      sounds.push(audio.length / SAMPLE_RATE);
      doubts.push(doubtful);
    },
    onCaption({ id, text, final, voice }) {
      assert.match(id, /^[\w-]{1,40}$/, 'the server refuses any others');
      assert.ok(!finished.has(id), `"${text}" comes after the end of its caption`);
      if (final) finished.add(id);
      if (final && !text) shown.delete(id);
      else shown.set(id, `${voice ? `${voice + 1}: ` : ''}${text}${final ? '' : '…'}`);
    },
  });
  await settle();
  const send = async (...events: SegmentEvent[]) => {
    for (const event of events) detector.send(event);
    await settle();
  };
  return { captioner, send, sounds, doubts, captions: () => [...shown.values()] };
}

const audio = (seconds: number) => new Float32Array(seconds * SAMPLE_RATE);
const pause = (seconds: number, quiet = 1): Pause => ({ samples: seconds * SAMPLE_RATE, quiet: quiet * SAMPLE_RATE });
const snapshot = (utterance: number, seconds: number, pauses: Pause[] = [], paused = false): SegmentEvent =>
  ({ type: 'snapshot', utterance, audio: audio(seconds), pauses, paused });
const start = (utterance: number): SegmentEvent => ({ type: 'start', utterance, samples: 0 });
const end = (utterance: number, seconds: number, pauses: Pause[] = []): SegmentEvent =>
  ({ type: 'end', utterance, audio: audio(seconds), pauses });
/** Answers in this order, and checks what is asked. */
async function answer(...answers: [seconds: number, text: string][]): Promise<void> {
  for (const [seconds, text] of answers) {
    // Messages between ports can take longer than it takes to settle.
    for (let i = 0; i < 400 && !asked; i++) await new Promise((resolve) => realTimeout(resolve, 5));
    assert.equal(asked?.seconds, seconds, `before "${text}"`);
    await asked!.answer(text);
  }
}

test('somebody who thinks in the middle of a sentence gets one caption', async () => {
  const { send, captions, sounds } = await listen();
  await send(start(1), snapshot(1, 2, [], true));
  await answer([2, 'I went to the.']);
  assert.deepEqual(captions(), ['I went to the.…']);
  await send(snapshot(1, 3, [pause(2)]));
  await answer([1, 'Station and.']);
  assert.deepEqual(captions(), ['I went to the Station…'], 'the new words are there at once');
  await answer([3, 'I went to the station and.']);
  await send(snapshot(1, 5, [pause(2)], true));
  await answer([5, 'I went to the station and met a friend.']);
  await send(end(1, 5, [pause(2)]));
  assert.deepEqual(captions(), ['I went to the station and met a friend.']);
  assert.equal(asked, undefined, 'it is not transcribed again');
  assert.deepEqual([sounds, detector.cuts], [[5], []]);
});

test('words that may be wrong are known when the caption is finished, and the model can say what else they could be', async () => {
  const { captioner, send, doubts } = await listen();
  await send(start(1), end(1, 2));
  for (let i = 0; i < 400 && !asked; i++) await new Promise((resolve) => realTimeout(resolve, 5));
  await asked!.answer('Thanks, Kristen.', [{ from: 8, to: 15 }]);
  assert.deepEqual(doubts, [[{ from: 8, to: 15 }]]);

  const ask = () => captioner.reconsider(audio(2), ['en', 'ja'], { from: 8, to: 15, text: 'Thanks, Kristen.', language: 'en' });
  options = { type: 'options', options: [{ from: 8, to: 15, text: 'Kirsten' }] };
  assert.deepEqual(await ask(), [{ from: 8, to: 15, text: 'Kirsten' }]);
  assert.deepEqual([reconsidered?.audio.length, reconsidered?.text], [2 * SAMPLE_RATE, 'Thanks, Kristen.']);

  const warn = console.warn;
  console.warn = () => {};
  options = { type: 'error', message: 'the GPU is gone' };
  assert.deepEqual(await ask(), [], 'it has none, but the page goes on');
  assert.deepEqual(await ask(), [], 'there is no model now');
  await send(start(2), end(2, 3));
  await answer([3, 'And now a new one.']);
  console.warn = warn;
});

test('somebody else at the same microphone gets their own captions', async () => {
  heard = [];
  const speakers = new Speakers();
  const { send, captions } = await listen(speakers);
  const say = (...parts: [who: number, seconds: number][]) => {
    const sound = new Float32Array(parts.reduce((sum, [, seconds]) => sum + seconds, 0) * SAMPLE_RATE);
    let at = 0;
    for (const [who, seconds] of parts) sound.fill(who, at, (at += seconds * SAMPLE_RATE));
    for (let i = 0; i < sound.length; i += 101) sound[i]! += Math.random() / 1000;
    return sound;
  };
  const voices = async () => {
    for (const answer of heard.splice(0)) answer();
    await settle();
  };
  for (const [i, who] of [1, 1, 2, 2].entries()) {
    await send(start(i + 1), { ...end(i + 1, 1), audio: say([who, 3 + i]) } as SegmentEvent);
    await answer([3 + i, `Sentence ${i + 1}.`]);
    await voices();
  }
  assert.equal(speakers.who(say([1, 1]), []), 1, 'now there are two');

  // One of them asks, and the other one answers after a short pause.
  const sound = say([1, 2], [2, 3]);
  const asking: SegmentEvent = { type: 'snapshot', utterance: 5, audio: sound, pauses: [pause(2, 0.3)], paused: true };
  await send(start(5), asking);
  await answer([5, 'Shall we go? Yes, that is a good idea.']);
  assert.equal(captions().at(-1), '2: Shall we go? Yes, that is a good idea.…', 'nobody knows better yet');
  await voices();
  await answer([2, 'Shall we go?'], [3, 'Yes, that is a good idea.']);
  assert.deepEqual(captions().slice(-2), ['Shall we go?', '2: Yes, that is a good idea.…']);
  assert.deepEqual(detector.cuts.map(({ utterance, samples }) => [utterance, samples / SAMPLE_RATE]), [[5, 2]]);
  // The detector cuts it there as well, and then everything is known already.
  await send({ ...end(5, 2), audio: sound.slice(0, 2 * SAMPLE_RATE) } as SegmentEvent, start(6));
  await send({ ...end(6, 3), audio: sound.slice(2 * SAMPLE_RATE) } as SegmentEvent);
  if (asked) await answer([3, 'Yes, that is a good idea.']);
  assert.deepEqual(captions().slice(-2), ['Shall we go?', '2: Yes, that is a good idea.']);
});

test('a finished sentence and the next one become two captions', async () => {
  const { send, captions, sounds } = await listen();
  await send(start(1), snapshot(1, 2, [], true));
  await answer([2, 'I went home.']);
  await send(snapshot(1, 3, [pause(2)]));
  await answer([1, 'It was late.'], [3, 'I went home. It was late.']);
  assert.deepEqual(captions(), ['I went home.', 'It was…'], 'without waiting for the detector');
  assert.deepEqual(detector.cuts, [{ utterance: 1, samples: 2 * SAMPLE_RATE }]);

  // This was on its way before the detector knew it. Then it goes on with the rest.
  await send(snapshot(1, 4, [pause(2)]));
  await answer([2, 'It was late already.']);
  await send(end(1, 2), start(2), snapshot(2, 3, [], true));
  await answer([3, 'It was late already, I think.']);
  await send(end(2, 3));
  assert.deepEqual(captions(), ['I went home.', 'It was late already, I think.']);
  assert.deepEqual(sounds, [2, 3]);
});

test('if they stop talking before it is known, the rest is not lost', async () => {
  const { send, captions, sounds } = await listen();
  await send(start(1), snapshot(1, 2, [], true));
  await answer([2, 'I went home.']);
  await send(snapshot(1, 3, [pause(2)]));
  await send(end(1, 4, [pause(2)])); // while the model is still busy
  await answer([1, 'It was late.'], [3, 'I went home. It was late.'], [4, 'I went home. It was late already.'], [2, 'It was late already.']);
  assert.deepEqual(captions(), ['I went home.', 'It was late already.']);
  assert.equal(asked, undefined);
  assert.deepEqual([sounds, detector.cuts], [[2, 2], []]);
});

test('a preview that takes too long does not come after the finished caption', async () => {
  const { send, captions } = await listen();
  await send(start(1), snapshot(1, 2, [], true));
  await answer([2, 'I went home.']);
  await send(snapshot(1, 2.5, [pause(2, 0.5)]));
  await send(end(1, 2)); // cut after 20 s, for example
  assert.deepEqual(captions(), ['I went home.']);
  await answer([2.5, 'I went home. And.']);
  assert.deepEqual(captions(), ['I went home.']);
});

test('if the rest was nothing after all, it disappears', async () => {
  const { send, captions } = await listen();
  await send(start(1), snapshot(1, 2, [], true));
  await answer([2, 'I went home.']);
  await send(snapshot(1, 3, [pause(2)]));
  await answer([1, 'Yeah I.'], [3, 'I went home. Yeah I.']);
  assert.deepEqual(captions(), ['I went home.', 'Yeah…']);
  await send(end(1, 2), start(2), { type: 'discard', utterance: 2 });
  assert.deepEqual(captions(), ['I went home.']);
});

test('the names of captions stay short, however long somebody talks', async () => {
  const { send, captions } = await listen();
  await send(start(1), snapshot(1, 2, [], true));
  await answer([2, 'I went home.']);
  for (let i = 1; i <= 60; i++) {
    await send(snapshot(i, 3, [pause(2)], true));
    await answer([1, 'It was late.'], [3, 'I went home. It was late.']);
    await send(end(i, 2), start(i + 1), snapshot(i + 1, 2, [], true));
    await answer([2, 'I went home.']);
  }
  assert.equal(captions().length, 61);
});
