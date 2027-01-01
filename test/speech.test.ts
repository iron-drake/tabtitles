import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanText, isLooping, withoutLastWord } from '../src/speech/clean-text.ts';
import { DecodeQueue, type DecodeJob } from '../src/speech/decode-queue.ts';
import { LANGUAGES, type Pair } from '../shared/languages.ts';
import { canTellApart, isWrittenIn, languageOf } from '../src/languages.ts';
import { planOf, plansFor, thisDevice, type Device, type Wish } from '../src/speech/plans.ts';
import { FRAME, SAMPLE_RATE, Segmenter, duration, isLong, type SegmentEvent } from '../src/speech/segmenter.ts';

// ---- Segmenter ----

const perSecond = SAMPLE_RATE / FRAME;

type Span = [seconds: number, probability: number];

/** Feeds spans of [seconds, probability]; each frame is filled with its own index for tracing. */
function segment(...spans: Span[]): SegmentEvent[] {
  const segmenter = new Segmenter();
  let index = 0;
  return spans.flatMap(([seconds, probability]) =>
    Array.from({ length: Math.round(seconds * perSecond) }, () =>
      segmenter.push(new Float32Array(FRAME).fill(index++), probability),
    ).flat(),
  );
}
const seconds = (audio: Float32Array) => audio.length / SAMPLE_RATE;
const ends = (events: SegmentEvent[]) => events.filter((e) => e.type === 'end');
/** Compare these instead of the events: a failed comparison of audio takes gigabytes to print. */
const types = (events: SegmentEvent[]) => events.map((e) => e.type);

test('one sentence becomes one utterance with a little audio before and after it', () => {
  const events = segment([2, 0.02], [3, 0.95], [4, 0.02]);
  assert.equal(events[0]?.type, 'start');
  const [end, ...more] = ends(events);
  assert.equal(more.length, 0);
  assert.ok(end && seconds(end.audio) > 3.4 && seconds(end.audio) < 3.7, `got ${end && seconds(end.audio)} s`);
  // Starts about 0.3 s before the speech did, and nothing is missing or repeated in between.
  assert.ok(Math.abs(end.audio[0]! - (2 * perSecond - 10)) <= 1);
  for (let i = FRAME; i < end.audio.length; i += FRAME) assert.equal(end.audio[i]! - end.audio[i - FRAME]!, 1);
});

test('silence and clicks never produce audio to transcribe, but a quick "yes" does', () => {
  const clicks = segment([5, 0.1], [0.03, 0.9], [1, 0.05], [0.06, 0.8], [1, 0.05]);
  assert.deepEqual(types(clicks), ['start', 'discard', 'start', 'discard']);
  assert.equal(ends(segment([2, 0.05], [0.13, 0.9], [4, 0.05])).length, 1);
});

test('interim snapshots start after one second and then come twice a second', () => {
  const snapshots = segment([1, 0.02], [4, 0.95]).filter((e) => e.type === 'snapshot');
  const lengths = snapshots.map((e) => seconds(e.audio));
  assert.ok(Math.abs(lengths[0]! - 1) < 0.05 && lengths.length === 7, `got ${lengths}`);
  for (let i = 1; i < lengths.length; i++) assert.ok(Math.abs(lengths[i]! - lengths[i - 1]! - 0.5) < 0.05);
});

test('the snapshot taken at a pause is exactly the audio of the final utterance', () => {
  const events = segment([2, 0.9], [4, 0.05]);
  const paused = events.find((e) => e.type === 'snapshot' && e.paused);
  const [end] = ends(events);
  assert.ok(paused?.type === 'snapshot' && end);
  assert.equal(paused.audio.length, end.audio.length);
  assert.ok(paused.audio.every((sample, i) => sample === end.audio[i]));
  assert.ok(events.indexOf(paused) < events.indexOf(end));
});

test('people can stop for up to three seconds to think, and most of the quiet is left out', () => {
  const events = segment([2, 0.9], [2.5, 0.05], [2, 0.9], [4, 0.05]);
  const [whole, ...more] = ends(events);
  assert.ok(whole && more.length === 0);
  assert.ok(Math.abs(seconds(whole.audio) - 4.7) < 0.1, `got ${seconds(whole.audio)} s`);
  const [pause, ...others] = whole.pauses;
  assert.ok(pause && others.length === 0 && isLong(pause));
  assert.ok(Math.abs(pause.quiet / SAMPLE_RATE - 2.5) < 0.05);
  assert.ok(Math.abs(duration(whole.audio.length, whole.pauses) / SAMPLE_RATE - 6.7) < 0.1, 'it is still known how long it took');
  const before = events.find((e) => e.type === 'snapshot' && e.paused);
  assert.ok(before?.type === 'snapshot' && before.audio.length === pause.samples, 'there was a snapshot of what came before');
  assert.equal(ends(segment([2, 0.9], [3.1, 0.05], [2, 0.9], [4, 0.05])).length, 2, 'but not forever');
});

test('short pauses are known, but everything stays in the audio', () => {
  const [whole] = ends(segment([2, 0.9], [0.4, 0.05], [2, 0.9], [0.1, 0.05], [1, 0.9], [4, 0.05]));
  assert.ok(whole);
  assert.equal(whole.pauses.length, 1);
  assert.ok(!isLong(whole.pauses[0]!));
  for (let i = FRAME; i < whole.audio.length; i += FRAME) assert.equal(whole.audio[i]! - whole.audio[i - FRAME]!, 1);
});

test('others hear when somebody falls quiet, and when they go on', () => {
  const events = segment([2, 0.9], [0.5, 0.05], [2, 0.9], [2, 0.05], [2, 0.9], [4, 0.05]);
  const others = events.filter((e) => e.type !== 'snapshot');
  assert.deepEqual(types(others), ['start', 'quiet', 'resumed', 'quiet', 'end']);
});

test('a click while somebody is thinking is forgotten', () => {
  const [whole, ...more] = ends(segment([2, 0.9], [1, 0.05], [0.06, 0.9], [1, 0.05], [0.06, 0.9], [0.5, 0.05], [2, 0.9], [4, 0.05]));
  assert.ok(whole && more.length === 0);
  assert.equal(whole.pauses.length, 1);
  assert.ok(Math.abs(whole.pauses[0]!.quiet / SAMPLE_RATE - 2.62) < 0.1, `got ${whole.pauses[0]!.quiet / SAMPLE_RATE} s`);
  const clicks: Span[] = Array.from({ length: 8 }, (_, i) => (i % 2 ? [0.6, 0.05] : [0.06, 0.9]));
  assert.equal(ends(segment([2, 0.9], [1, 0.05], ...clicks)).length, 1, 'and does not make the wait longer');
});

/** Feeds a segmenter bit by bit. */
function feeder() {
  const segmenter = new Segmenter();
  let index = 0;
  const feed = (length: number, probability: number) =>
    Array.from({ length: Math.round(length * perSecond) }, () =>
      segmenter.push(new Float32Array(FRAME).fill(index++), probability),
    ).flat();
  return { segmenter, feed };
}

test('when a sentence turns out to be finished, the rest becomes an utterance of its own', () => {
  const { segmenter, feed } = feeder();
  feed(3, 0.9);
  feed(1.5, 0.05);
  const snapshot = feed(1.2, 0.9).find((e) => e.type === 'snapshot');
  assert.ok(snapshot?.type === 'snapshot');
  const [pause] = snapshot.pauses;
  const [end, start, ...more] = segmenter.cut({ utterance: snapshot.utterance, samples: pause!.samples });
  assert.ok(end?.type === 'end' && start?.type === 'start' && more.length === 0);
  assert.equal(end.audio.length, pause!.samples);
  assert.ok(Math.abs(start.samples / SAMPLE_RATE - 1.5) < 0.1, `began ${start.samples / SAMPLE_RATE} s ago`);
  assert.equal(start.utterance, end.utterance + 1);

  const rest = feed(0.1, 0.9).find((e) => e.type === 'snapshot'); // at once, because the words were already shown
  assert.ok(rest?.type === 'snapshot' && rest.utterance === start.utterance && rest.pauses.length === 0);
  assert.ok(rest.audio[0]! > end.audio.at(-1)!, 'nothing twice');
  feed(1, 0.05);
  assert.deepEqual(types(feed(0.5, 0.9)), ['resumed']);
  assert.equal(ends(feed(4, 0.05))[0]!.pauses.length, 1, 'and it can have pauses');
});

test('if they have fallen quiet again by then, the rest can still be transcribed', () => {
  const { segmenter, feed } = feeder();
  feed(3, 0.9);
  feed(1, 0.05);
  feed(1, 0.9);
  const snapshot = feed(1, 0.05).find((e) => e.type === 'snapshot');
  assert.ok(snapshot?.type === 'snapshot' && snapshot.paused);
  const events = segmenter.cut({ utterance: snapshot.utterance, samples: snapshot.pauses[0]!.samples });
  assert.deepEqual(types(events), ['end', 'start', 'snapshot']);
  const rest = events.at(-1)!;
  assert.ok(rest.type === 'snapshot' && rest.paused);
  assert.equal(rest.audio.length, snapshot.audio.length - snapshot.pauses[0]!.samples);
  const after = feed(3, 0.05);
  assert.deepEqual(types(after), ['quiet', 'end']);
  assert.equal(ends(after)[0]!.audio.length, rest.audio.length);
});

test('news of a finished sentence that comes too late changes nothing', () => {
  const { segmenter, feed } = feeder();
  feed(3, 0.9);
  feed(1, 0.05);
  const snapshot = feed(1, 0.9).find((e) => e.type === 'snapshot');
  assert.ok(snapshot?.type === 'snapshot');
  const cut = { utterance: snapshot.utterance, samples: snapshot.pauses[0]!.samples };
  assert.equal(ends(feed(4, 0.05)).length, 1);
  assert.deepEqual(segmenter.cut(cut), [], 'it is over');
  feed(3, 0.9);
  feed(1, 0.05);
  feed(1, 0.9);
  assert.deepEqual(segmenter.cut(cut), [], 'looks the same, but belongs to an earlier utterance');
});

test('unsure frames neither start speech nor end it', () => {
  assert.deepEqual(types(segment([3, 0.45])), []);
  assert.equal(ends(segment([1, 0.9], [4, 0.45], [1, 0.9], [4, 0])).length, 1);
});

test('someone who never pauses is cut at their softest moment, without losing audio', () => {
  const events = segment([14, 0.9], [0.1, 0.55], [16, 0.9], [4, 0]);
  const parts = ends(events);
  assert.equal(parts.length, 2);
  assert.ok(Math.abs(seconds(parts[0]!.audio) - 14) < 0.1, 'cut at the dip');
  assert.ok(parts.every((p) => seconds(p.audio) <= 20));
  assert.equal(parts[1]!.audio[0]! - parts[0]!.audio.at(-1)!, 1);
  assert.notEqual(parts[0]!.utterance, parts[1]!.utterance);
});

test('it is known when each utterance began, also after such a cut', () => {
  const segmenter = new Segmenter();
  const began: number[] = [];
  let heard = 0;
  for (const [length, probability] of [[2, 0.02], [14, 0.95], [0.1, 0.6], [16, 0.95], [2, 0.02]] as const) {
    for (const end = heard + length * SAMPLE_RATE; heard < end; ) {
      heard += FRAME;
      for (const event of segmenter.push(new Float32Array(FRAME), probability)) {
        if (event.type === 'start') began.push((heard - event.samples) / SAMPLE_RATE);
      }
    }
  }
  assert.equal(began.length, 2);
  assert.ok(Math.abs(began[0]! - 1.7) < 0.1 && Math.abs(began[1]! - 16) < 0.2, `began at ${began} s`);
});

test('someone who never finishes a sentence is cut at their longest pause', () => {
  const [first, second, ...more] = ends(segment([3, 0.9], [2, 0.05], [9, 0.9], [0.6, 0.05], [3, 0.9], [0.3, 0.05], [8, 0.9], [4, 0]));
  assert.ok(first && second && more.length === 0);
  assert.ok(Math.abs(seconds(first.audio) - 12.7) < 0.1, `got ${seconds(first.audio)} s. The first pause would leave too much`);
  assert.deepEqual([first.pauses.length, second.pauses.length], [1, 1]);
});

test('turning the microphone off mid-word still ends the utterance', () => {
  const segmenter = new Segmenter();
  for (let i = 0; i < 40; i++) segmenter.push(new Float32Array(FRAME), 0.9);
  assert.deepEqual(types(segmenter.flush()), ['end']);
  assert.deepEqual(types(segmenter.flush()), []);
});

// ---- DecodeQueue ----

/** A pretend speech model that finishes when told to, and a clock that only moves by hand. */
function fakeModel() {
  const started: number[] = [];
  const emitted: string[] = [];
  let clock = 0;
  let finish: (failed: boolean) => void = () => {};
  const queue = new DecodeQueue<DecodeJob, string>(
    ({ audio }) => {
      started.push(audio.length);
      return new Promise((resolve) => (finish = (failed) => resolve(failed ? null : `text${audio.length}`)));
    },
    ({ utterance, final }, text) => emitted.push(`${utterance}:${text ?? ''}${final ? '!' : ''}`),
    (a, b) => a.audio.length + b.audio.length <= 100,
    () => clock,
  );
  const add = (utterance: number, samples: number, kind: 'interim' | 'paused' | 'final') => {
    const audio = new Float32Array(samples);
    queue.add({ utterance: String(utterance), audio, final: kind === 'final', paused: kind === 'paused' });
  };
  const done = async (ms = 0, failed = false) => {
    clock += ms;
    finish(failed);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const fail = () => done(0, true);
  return { queue, add, done, fail, started, emitted };
}

test('a finished caption never comes from a draft, for which a model takes less trouble', async () => {
  const { add, done, started, emitted } = fakeModel();
  add(1, 10, 'interim');
  add(1, 10, 'final'); // the microphone was turned off at the same moment
  await done();
  await done();
  add(2, 20, 'interim');
  await done();
  add(2, 20, 'final');
  await done();
  assert.deepEqual(started, [10, 10, 20, 20]);
  assert.deepEqual(emitted, ['1:text10', '1:text10!', '2:text20', '2:text20!']);
});

test('only the newest interim is decoded, and finals go first', async () => {
  const { add, done, started, emitted } = fakeModel();
  add(1, 10, 'interim');
  add(1, 20, 'interim');
  add(1, 30, 'interim');
  add(1, 40, 'final');
  add(2, 11, 'interim');
  add(2, 21, 'interim');
  await done();
  await done();
  await done();
  assert.deepEqual(started, [10, 40, 21]);
  assert.deepEqual(emitted, ['1:text10', '1:text40!', '2:text21']);
});

test('text decoded during the pause is reused as final, whether finished or still running', async () => {
  const finished = fakeModel();
  finished.add(1, 30, 'paused');
  await finished.done();
  finished.add(1, 30, 'final');
  assert.deepEqual(finished.started, [30]);
  assert.deepEqual(finished.emitted, ['1:text30', '1:text30!']);

  const running = fakeModel();
  running.add(1, 30, 'paused');
  running.add(1, 30, 'final');
  await running.done();
  assert.deepEqual(running.started, [30]);
  assert.deepEqual(running.emitted, ['1:text30!']);
});

test('a slow model rests after interims, but never makes a pause or a final wait', async () => {
  const { add, done, started } = fakeModel();
  add(1, 10, 'interim');
  await done(2000);
  add(1, 20, 'interim');
  assert.deepEqual(started, [10], 'resting');
  add(1, 25, 'paused');
  assert.deepEqual(started, [10, 25]);
  await done(2000);
  add(2, 5, 'interim');
  assert.deepEqual(started, [10, 25, 5], 'no rest after a pause');
  add(3, 50, 'final');
  await done(2000);
  assert.deepEqual(started, [10, 25, 5, 50]);
});

test('what was said before a pause is transcribed even if they go on in the meantime', async () => {
  const { queue, add, done, started } = fakeModel();
  add(1, 10, 'interim');
  add(1, 20, 'paused');
  add(1, 30, 'interim');
  add(1, 40, 'interim');
  await done();
  await done();
  assert.deepEqual(started, [10, 20, 40]);
  add(1, 50, 'paused');
  add(1, 60, 'interim');
  queue.forgetInterim(); // the sentence was finished
  await done();
  add(2, 5, 'interim');
  assert.deepEqual(started, [10, 20, 40, 5]);
});

test('the rest of an utterance comes before everything that waits', async () => {
  const { queue, add, done, started } = fakeModel();
  add(1, 10, 'final');
  add(2, 200, 'final');
  add(3, 5, 'interim');
  queue.addRest({ utterance: '1b', audio: new Float32Array(7), final: true });
  for (let i = 0; i < 3; i++) await done();
  assert.deepEqual(started, [10, 7, 200, 5]);
});

test('finals that pile up are transcribed together, up to a limit', async () => {
  const { queue, add, done, started, emitted } = fakeModel(); // may join up to 100 samples
  add(1, 10, 'final');
  add(2, 40, 'final');
  add(3, 50, 'final');
  add(4, 60, 'final');
  assert.equal(queue.backlog, 4);
  await done();
  await done();
  await done();
  assert.deepEqual(started, [10, 90, 60]);
  assert.deepEqual(emitted, ['1:text10!', '2:text90!', '3:!', '4:text60!']);
});

test('an utterance that was joined to another keeps its live text until the joined text is there', async () => {
  const { add, done, emitted } = fakeModel();
  add(1, 10, 'interim');
  add(1, 20, 'final');
  add(2, 30, 'final');
  await done();
  assert.deepEqual(emitted, ['1:text10']);
  await done();
  assert.deepEqual(emitted, ['1:text10', '1:text50!', '2:!']);
});

test('a very slow model only does pauses and finals', async () => {
  const { add, done, started } = fakeModel();
  add(1, 10, 'final');
  await done(3000);
  await done(60_000); // long after it has rested
  add(2, 20, 'interim');
  assert.deepEqual(started, [10]);
  add(2, 30, 'paused');
  assert.deepEqual(started, [10, 30]);
});

test('after a long sentence that took long, a new one is shown live again', async () => {
  const { add, done, started } = fakeModel();
  add(1, 100, 'final');
  await done(3000);
  await done(60_000); // long after it has rested
  add(2, 10, 'interim');
  assert.deepEqual(started, [100, 10]);
  await done(300);
  await done(60_000);
  add(2, 90, 'interim');
  assert.deepEqual(started, [100, 10], 'until it gets too long as well');
});

test('when the final decode fails, the last interim text stands', async () => {
  const { add, done, fail, emitted } = fakeModel();
  add(1, 10, 'interim');
  await done();
  add(1, 20, 'final');
  await fail();
  add(2, 30, 'final');
  await fail();
  assert.deepEqual(emitted, ['1:text10', '1:text10!', '2:!']);
});

test('the backlog counts finished utterances that have no text yet', async () => {
  const { queue, add, done } = fakeModel();
  add(1, 10, 'final');
  add(2, 20, 'final');
  add(3, 30, 'interim');
  assert.equal(queue.backlog, 2);
  await done();
  assert.equal(queue.backlog, 1);
});

// ---- Choice of model ----

test('the best model for the device comes first, and the last one runs on any device', () => {
  const laptop = { gpu: true, gpuForCohere: true, phone: false, crashed: [], tooSlow: {} };
  const phone = { ...laptop, phone: true };
  const old = { ...laptop, gpu: false, gpuForCohere: false };
  const oldBrowser = { ...laptop, gpuForCohere: false };
  const ids = (pair: Pair, model: Wish['model'], device: Device, gpu = true) =>
    plansFor(pair, { model, gpu }, device).map((plan) => plan.id);
  assert.deepEqual(ids(['en', 'ja'], 'auto', laptop), ['nanoGpu', 'nanoCpu', 'tinyGpu', 'tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'auto', old), ['nanoCpu', 'tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'auto', oldBrowser), ['nanoCpu', 'tinyGpu', 'tiny'], 'TinyASR needs less of it');
  assert.deepEqual(ids(['en', 'ja'], 'auto', phone), ['tinyGpu', 'tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'auto', { ...old, phone: true }), ['tiny']);
  assert.deepEqual(ids(['en', 'de'], 'auto', laptop), ['nanoGpu', 'nanoCpu', 'tinyGpu', 'tiny'], 'also with the same letters');
  assert.deepEqual(ids(['en', 'ru'], 'auto', laptop), ['tinyGpu', 'tiny'], 'Cohere does not know Russian');
  // Without the tick in "Use GPU when available"
  assert.deepEqual(ids(['en', 'ja'], 'auto', laptop, false), ['nanoCpu', 'tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'auto', phone, false), ['tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'cohere', phone, false), ['nanoCpu', 'tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'tiny', laptop, false), ['tiny']);
  // Picked by hand
  assert.deepEqual(ids(['en', 'ja'], 'tiny', laptop), ['tinyGpu', 'tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'tiny', old), ['tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'cohere', laptop), ['nanoGpu', 'nanoCpu', 'tinyGpu', 'tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'cohere', old), ['nanoCpu', 'tiny'], 'also if the GPU went away');
  assert.deepEqual(ids(['en', 'ja'], 'cohere', phone), ['nanoGpu', 'tinyGpu', 'tiny'], 'if it does not fit, not twice');
  assert.deepEqual(ids(['en', 'ru'], 'cohere', old), ['tiny'], 'in a room with other languages');
  // After a crash
  assert.deepEqual(ids(['en', 'ja'], 'auto', { ...laptop, crashed: ['nanoGpu'] }), ['tiny'], 'nothing as large again');
  assert.deepEqual(ids(['en', 'ja'], 'cohere', { ...phone, crashed: ['nanoGpu'] }), ['tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'tiny', { ...phone, crashed: ['tinyGpu'] }), ['tiny'], 'the GPU can be the reason');
  // On the next visit
  assert.deepEqual(ids(['en', 'ja'], 'auto', { ...old, tooSlow: { nanoCpu: 3100 } }), ['tiny'], 'not again');
  assert.deepEqual(ids(['en', 'ja'], 'auto', { ...laptop, tooSlow: { nanoGpu: 3100 } }), ['nanoCpu', 'tinyGpu', 'tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'auto', { ...phone, tooSlow: { tinyGpu: 2500 } }), ['tiny']);
  assert.deepEqual(ids(['en', 'ja'], 'cohere', { ...old, tooSlow: { nanoCpu: 3100 } }), ['nanoCpu', 'tiny'], 'on request');
  const slow = { ...laptop, tooSlow: { nanoGpu: 2400, nanoCpu: 3100 } };
  assert.deepEqual(ids(['en', 'ja'], 'cohere', slow), ['nanoGpu', 'tinyGpu', 'tiny'], 'the less slow one');
});

test('TinyASR loads what the languages of the room need, and nothing else', () => {
  const files = (...pair: Pair) => planOf('tiny', pair).packs!.map(({ name }) => name);
  assert.deepEqual(files('ja', 'en'), ['en-ru-uk', 'ja']);
  assert.deepEqual(files('en', 'es'), ['en-ru-uk', 'en-es-it-pt'], 'although the second one knows some English');
  assert.deepEqual(files('ru', 'en'), ['en-ru-uk']);
  assert.equal(planOf('tiny', ['en', 'ja']).megabytes, 76);
  assert.equal(planOf('tiny', ['en', 'ja']), planOf('tiny', ['ja', 'en']), 'the same model, so it is not loaded again');
  assert.equal(planOf('tiny', ['en', 'ru']), planOf('tiny', ['uk', 'en']));
  assert.notEqual(planOf('tinyGpu', ['en', 'ja']), planOf('tiny', ['en', 'ja']));
  for (const [i, language] of LANGUAGES.entries()) {
    const pair: Pair = [language, LANGUAGES[(i + 1) % LANGUAGES.length]!];
    const known = planOf('tiny', pair).packs!.flatMap(({ languages }) => languages);
    assert.ok(pair.every((each) => known.includes(each)), pair.join());
  }
});

test('the GPU is used if the browser really offers one, and if not, the page can say why', async () => {
  const noGpu = async (requestAdapter?: () => Promise<unknown>, { secure = true, promiseIntegration = true } = {}) => {
    const fakes = {
      navigator: { userAgent: '', gpu: requestAdapter && { requestAdapter } },
      WebAssembly: promiseIntegration ? { Suspending: class {} } : {},
      isSecureContext: secure,
      sessionStorage: { getItem: () => null },
    };
    const originals = Object.keys(fakes).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    for (const [name, value] of Object.entries(fakes)) Object.defineProperty(globalThis, name, { value, configurable: true });
    const device = await thisDevice().finally(() => {
      for (const [name, original] of originals) {
        if (original) Object.defineProperty(globalThis, name, original);
        else Reflect.deleteProperty(globalThis, name);
      }
    });
    assert.equal(device.gpuForCohere, !device.noGpu);
    assert.ok(device.gpu || !device.gpuForCohere);
    return device.noGpu ?? '';
  };
  const real = async () => ({ info: { isFallbackAdapter: false } });
  const imitation = async () => ({ info: { isFallbackAdapter: true } });
  assert.equal(await noGpu(real), '');
  assert.match(await noGpu(real, { secure: false }), /https/);
  assert.match(await noGpu(undefined), /This browser cannot/);
  assert.match(await noGpu(real, { promiseIntegration: false }), /This browser cannot/);
  assert.match(await noGpu(async () => null), /found no GPU/);
  assert.match(await noGpu(imitation), /found no GPU/);
  assert.match(await noGpu(() => Promise.reject(new Error('driver'))), /found no GPU/);
});

test('a name can only be expected in a text with the same letters', () => {
  for (const [language, name] of [['en', 'Bill'], ['de', 'Jürgen'], ['ja', '齋藤'], ['ja', 'アレックス'], ['ja', 'Alex 田中'], ['ru', 'Олег']] as const) {
    assert.ok(isWrittenIn(language, name), `${language}, ${name}`);
  }
  assert.ok(!isWrittenIn('ja', 'Bill'), 'ビル is also a building');
  assert.ok(!isWrittenIn('en', '齋藤') && !isWrittenIn('en', 'Олег') && !isWrittenIn('ru', 'Oleg'));
});

test('a text shows which of two languages it is in, if they are written differently', () => {
  assert.ok(canTellApart(['en', 'ja']));
  assert.ok(canTellApart(['ko', 'zh']));
  assert.ok(!canTellApart(['en', 'de']), 'same letters');
  assert.ok(!canTellApart(['ja', 'zh']), 'some letters are the same');
  for (const languages of [['en', 'ja'], ['ja', 'en']] as const) {
    assert.equal(languageOf("Let's meet at 3.", languages), 'en');
    assert.equal(languageOf('はい。', languages), 'ja');
    assert.equal(languageOf('Zoomで共有します。', languages), 'ja');
  }
  assert.equal(languageOf('네, 알겠습니다.', ['ja', 'ko']), 'ko');
});

// ---- Text ----

test('sound effects and endless repetition are removed from transcripts', () => {
  for (const noise of ['', ' ', '[BLANK_AUDIO]', ' [Music]', '♪♪', '(upbeat music)', '（拍手）', '*sighs*', '...', '[Applause] ♪']) {
    assert.equal(cleanText(noise), '', JSON.stringify(noise));
  }
  assert.equal(cleanText(' Thanks [laughs] everyone.'), 'Thanks everyone.');
  assert.equal(cleanText('I see. '.repeat(30)), 'I see. I see. I see.');
  assert.equal(cleanText('ははははははははは'), 'ははは');
});

test('the last word can be left out, also where words are not separated by spaces', () => {
  assert.equal(withoutLastWord("What's your country, don't?", 'en'), "What's your country,");
  assert.equal(withoutLastWord('Yes.', 'en'), '');
  assert.equal(withoutLastWord('', 'en'), '');
  assert.equal(withoutLastWord('今日は天気がいい', 'ja'), '今日は天気が');
});

test('repetition is noticed while it happens, but counting and emphasis are not mistaken for it', () => {
  const prompt = [1n, 2n, 3n, 4n];
  const tokens = (...text: number[]) => [...prompt, ...text.map(BigInt)];
  const repeat = (unit: number[], times: number) => tokens(...Array.from({ length: times }, () => unit).flat());
  assert.ok(isLooping(repeat([7], 12)));
  assert.ok(isLooping(repeat([7, 8, 9], 4)));
  assert.ok(isLooping(repeat([5, 6, 7, 8, 9, 10], 4)));
  assert.ok(!isLooping(repeat([7], 6)), 'no no no no no no');
  assert.ok(!isLooping(repeat([7, 8, 9], 3)), 'one two three, one two three, one two three');
  assert.ok(!isLooping(tokens(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13)));
});

test('everything people may really say is left alone', () => {
  for (const speech of [
    'Thank you.',
    'No, no, no, no!',
    'It costs $1000000 (one million).',
    'Call 555-5555.',
    'はい、はい、そうです。',
    'f(x) equals 2',
  ]) {
    assert.equal(cleanText(speech), speech);
  }
});
