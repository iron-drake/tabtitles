// Microphone in, captions out. Owns the audio graph, the voice detector and the speech model,
// and switches to another model when the current one cannot run on this device.

import type { Language, Pair } from '../../shared/languages.ts';
import { Unreachable, loadFile } from '../steady-fetch.ts';
import captureWorklet from './capture.worklet.ts?worker&url';
import type { Change, Span } from './changes.ts';
import { DecodeQueue, type DecodeJob } from './decode-queue.ts';
import {
  describeSlowness,
  onDevice,
  plansFor,
  rememberSpeed,
  thisDevice,
  type Plan,
  type Wish,
} from './plans.ts';
import { Recognizer, type LoadingNews } from './recognizer.ts';
import { SAMPLE_RATE, duration, type Cut, type Pause, type SegmentEvent } from './segmenter.ts';
import { Sentences, type Hear, type Reading } from './sentences.ts';
import type { Doubt, Transcript } from './serve.ts';
import type { Speakers } from './speakers.ts';
import { isTelephone } from './telephone.ts';
import type { DetectorNews } from './vad.worker.ts';

export type Status =
  | { state: 'off'; problem?: string }
  | ({ state: 'starting'; step: 'microphone' | 'model'; plan?: Plan } & LoadingNews)
  | {
      state: 'on';
      plan: Plan;
      milliseconds: number;
      speaking: boolean;
      behind: boolean;
      silent: boolean;
      unclear: boolean;
      /** The microphone has telephone quality. */
      telephone: boolean;
      /** Not listening at the moment. */
      paused: boolean;
      /** Why no better model is used, if one was tried. */
      problem: string;
      /** Its `deviceId`. */
      microphone: string;
    };

export interface CaptionerEvents {
  status(status: Status): void;
  /** Microphone loudness from 0 to 1, about 30 times a second. */
  level(level: number): void;
}

export interface StartOptions {
  /** They may switch between these two at any time. */
  pair: Pair;
  wish: Wish;
  /**
   * Called repeatedly for one `id` as the text improves. An empty final means nothing was said. `at` is when it began, and
   * `voice` who has said it, if there are `speakers`: 0 is the first person at this microphone.
   * May still be called after `stop()`, for the last words before it.
   */
  onCaption(caption: { id: string; text: string; final: boolean; lang: Language; at: number; voice?: number }): void;
  /** Tells apart the people at this microphone. */
  speakers?: Speakers;
  /** Names and terms that they will probably use, one per line. Asked again for every sentence, because they can change. */
  terms(): string;
  /** What the people who are there may be called. They can change, too. */
  names(): string[];
  /**
   * Exactly what the speech model was given for a finished caption, just before `onCaption`, and the parts of its text that
   * it was not sure of.
   */
  onSound(id: string, samples: Float32Array, doubts: readonly Span[]): void;
  /** The `deviceId` of the one to use, if it is there. */
  microphone?: string;
}

/** From turning the microphone on until turning it off. */
interface Session extends StartOptions {
  id: string;
  abort: AbortController;
  recognizer: Promise<Recognizer>;
  /** The line to the voice detector: frames of audio and news of finished sentences go in, utterances come back. */
  detector?: MessagePort;
  /** What is known about the utterances that are not finished. */
  open: Map<string, Sentences>;
  /** The language of their last sentence. */
  before?: Language;
  /** Missing between two utterances. */
  part?: Part;
  /** The newest version of what is being said. */
  latest?: Job;
  /** So many captions have begun. */
  count: number;
}

/** What becomes the next caption. */
interface Part {
  id: string;
  /** The detector's number of the utterance that it is in. */
  utterance: number;
  /** Where it begins there, if the detector does not know yet that a sentence was finished. */
  from: number;
  /** When it began. */
  at: number;
}

type Job = DecodeJob & { session: Session; pauses: readonly Pause[]; at: number };

/** Needing longer than this for a 3 s clip is too slow for live captions. */
const TOO_SLOW_MS = 2000;
/** Needing longer than this for it is too slow to hear long sentences again and again. */
const SLOW_MS = 750;
/** Not one sound for this long, not even noise, means that the microphone is muted or broken. */
const SILENT_MS = 5000;
/** Some microphones need a moment, for example those of Bluetooth headphones. */
const NO_NOISE_MS = 2000;
/** If nothing has been heard of the voice detector for this long, it does not come any more. */
const DETECTOR_MS = 60_000;
/** Speech of this length always gives some text, unless it is in a language the model does not expect. */
const UNCLEAR_SAMPLES = 3 * SAMPLE_RATE;
/** Shorter ones can consist of vowels only, which hardly have any high tones. */
const TELEPHONE_SAMPLES = 2 * SAMPLE_RATE;
/** The most audio to transcribe in one go. The models are not made for much more. */
const JOINED_SAMPLES = 25 * SAMPLE_RATE;
/** So many utterances waiting for their text means that the device is too slow. */
const BEHIND = 3;

export class Captioner {
  #events: CaptionerEvents;
  #session: Session | null = null;
  /** The model in use while listening; null while off or getting ready. */
  #active: Recognizer | null = null;
  #speaking = false;
  #silent = false;
  #unclear = false;
  /** So many sentences in a row had telephone quality. */
  #telephone = 0;

  #detector: { worker: Worker; ready: Promise<void> } | null = null;
  #queue: DecodeQueue<Job, Reading> = new DecodeQueue(
    (job) => this.#decode(job),
    (job, reading) => this.#written(job, reading),
    (a, b) =>
      a.session === b.session &&
      a.audio.length + b.audio.length <= JOINED_SAMPLES &&
      this.#queue.backlog >= BEHIND, // or two sentences in different languages would become one
  );

  /** Stays, so that turning the microphone on again is instant. But only one, because phones have little memory. */
  #loaded: Recognizer | null = null;
  #loading: Recognizer | null = null;
  #crashedOnce = new Set<Plan>();
  /** Too slow here, does not work at all, or crashed twice, in words for people who wonder why it is not used. */
  #avoid = new Map<Plan, string>();
  /** Those that could not be downloaded this time. */
  #missing = new Map<Plan, string>();
  /** It was in use until something happened to it, for example to the GPU. */
  #stopped: Plan | undefined;
  /** Those of the models that would have been better than the one in use. */
  #problem = '';
  #microphone = '';
  #paused = false;

  constructor(events: CaptionerEvents) {
    this.#events = events;
  }

  /** Call from a click: browsers only allow audio to start that way. */
  async start(options: StartOptions): Promise<void> {
    this.#endSession(); // without cancelling a download, because the next session may need the same model
    for (const plan of this.#avoid.keys()) if (plan.model === options.wish.model) this.#avoid.delete(plan); // picked on purpose
    this.#missing.clear();
    this.#stopped = undefined;
    const abort = new AbortController();
    const { signal } = abort;
    const openContext = () => {
      const context = new AudioContext({ sampleRate: SAMPLE_RATE }); // the browser converts the microphone's rate
      signal.addEventListener('abort', () => void context.close());
      return context;
    };
    // On a Mac with an audio interface, Firefox never starts one that is older than the microphone. Others want the click.
    const early = isFirefox ? undefined : openContext();
    const recognizer = new Promise<never>(() => {});
    const id = Date.now().toString(36);
    const session: Session = { ...options, id, abort, recognizer, open: new Map(), count: 0 };
    this.#session = session;
    if (options.speakers) options.speakers.onheard = () => this.#lookForOthers(session);
    try {
      this.#events.status({ state: 'starting', step: 'microphone' });
      let microphone = await openMicrophone(options.microphone);
      if (early && isMacSafari && !signal.aborted && (await isSilent(microphone, early))) {
        stopTracks(microphone);
        microphone = await openUntouched(options.microphone);
      }
      if (signal.aborted) return stopTracks(microphone);
      signal.addEventListener('abort', () => stopTracks(microphone));
      const track = microphone.getAudioTracks()[0]!;
      track.onended = () => this.#fail(session, 'The microphone was disconnected.');
      this.#microphone = track.getSettings().deviceId ?? '';
      const context = early ?? openContext();
      if (!early) void context.resume();

      session.recognizer = this.#bestModel(session);
      session.detector = this.#openDetector(session);
      const capture = loadFile(captureWorklet).then(() => context.audioWorklet.addModule(captureWorklet));
      const [model] = await Promise.all([session.recognizer, this.#detector!.ready, capture]);
      if (signal.aborted) return;
      this.#connect(session, context, microphone);
      this.#active = model;
      this.#reportOn();
    } catch (error) {
      if (!signal.aborted) this.#fail(session, explain(error));
    }
  }

  /** Whether not to listen for a while, for example because the page plays something itself. */
  set paused(paused: boolean) {
    this.#paused = paused;
    if (paused) this.#session?.detector?.postMessage(null); // ends the sentence, or it would go on afterwards
    this.#reportOn();
  }

  /** What else somebody could have said in a part of a caption. Nothing if there is no model at the moment that can tell. */
  async reconsider(samples: Float32Array, pair: Pair, doubt: Doubt): Promise<Change[]> {
    const recognizer = this.#loaded;
    try {
      return (await recognizer?.reconsider(samples, pair, doubt)) ?? [];
    } catch (error) {
      console.warn(`${recognizer!.plan.name} stopped working.`, error);
      this.#discard(recognizer!);
      return [];
    }
  }

  /** Words already spoken are still transcribed. */
  stop(): void {
    this.#loading?.close();
    this.#loading = null;
    this.#endSession();
  }

  #endSession(): void {
    if (!this.#session) return;
    this.#session.abort.abort();
    this.#session = null;
    this.#active = null;
    this.#speaking = this.#silent = this.#unclear = false;
    this.#telephone = 0;
    this.#events.level(0);
    this.#events.status({ state: 'off' });
  }

  #fail(session: Session, problem: string): void {
    if (session !== this.#session) return;
    this.stop();
    this.#events.status({ state: 'off', problem });
  }

  #loadDetector(): { worker: Worker; ready: Promise<void> } {
    const worker = new Worker(new URL('./vad.worker.ts', import.meta.url), { type: 'module', name: 'voice-detector' });
    const broken = (reason: string) => {
      clearTimeout(timer);
      worker.terminate();
      if (this.#detector?.worker !== worker) return;
      this.#detector = null; // so that the next attempt starts with a new one
      if (this.#session) this.#fail(this.#session, `The voice detector does not work: ${reason}`);
    };
    const patience = () => setTimeout(() => broken('it could not be loaded. Is your internet connection slow?'), DETECTOR_MS);
    let timer = patience();
    worker.onerror = ({ message }) => broken(message || 'it could not be loaded');
    const ready = new Promise<void>((resolve) => {
      worker.onmessage = ({ data }: MessageEvent<DetectorNews>) => {
        clearTimeout(timer);
        if (data === 'ready') resolve();
        else timer = patience();
      };
    });
    return { worker, ready };
  }

  #openDetector(session: Session): MessagePort {
    this.#detector ??= this.#loadDetector();
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }: MessageEvent<SegmentEvent>) => this.#heard(session, data);
    this.#detector.worker.postMessage(port2, [port2]);
    session.abort.signal.addEventListener('abort', () => port1.postMessage(null)); // end of audio
    return port1;
  }

  #connect(session: Session, context: AudioContext, microphone: MediaStream): void {
    const { signal } = session.abort;
    // No output: iPhones keep a page listening in the background only if it cannot play anything.
    const capture = new AudioWorkletNode(context, 'capture', {
      channelCount: 1,
      channelCountMode: 'explicit',
      numberOfOutputs: 0,
    });
    let lastSound = performance.now();
    capture.port.onmessage = ({ data: frame }: MessageEvent<Float32Array>) => {
      if (session !== this.#session) return;
      const loudness = this.#paused ? 0 : Math.sqrt(frame.reduce((sum, v) => sum + v * v, 0) / frame.length);
      if (loudness > 0 || this.#paused) lastSound = performance.now();
      this.#events.level(Math.min(1, loudness * 8));
      if (!this.#paused) session.detector!.postMessage(frame, [frame.buffer]);
    };
    context.createMediaStreamSource(microphone).connect(capture);

    // Phones pause audio during calls and while the browser is in the background.
    const resume = () => void context.resume().catch(() => {});
    resume();
    document.addEventListener('visibilitychange', resume, { signal });
    const timer = setInterval(() => {
      const silent = performance.now() - lastSound > SILENT_MS;
      if (silent === this.#silent) return;
      this.#silent = silent;
      this.#reportOn();
    }, 1000);
    signal.addEventListener('abort', () => clearInterval(timer));
  }

  #heard(session: Session, event: SegmentEvent): void {
    const { type, utterance } = event;
    if (type !== 'snapshot' && session === this.#session) {
      this.#speaking = type === 'start' || type === 'resumed';
      this.#reportOn();
    }
    if (type === 'start' && session.part?.utterance !== utterance) {
      const at = Math.round(Date.now() - (event.samples / SAMPLE_RATE) * 1000);
      session.part = { id: newId(session), utterance, from: 0, at };
    }
    const { id, from, at } = session.part!;
    // Only the rest after a finished sentence can have been shown before this is known.
    if (type === 'discard' && session.open.delete(id)) session.onCaption({ id, text: '', final: true, lang: session.pair[0], at });
    if (type !== 'snapshot' && type !== 'end') return;
    if (type === 'end' && event.audio.length <= from) {
      // Now the detector has cut it as well. The rest follows with the next number.
      session.part = { id, utterance: utterance + 1, from: from - event.audio.length, at };
      return;
    }
    if (type === 'end') session.part = undefined;
    const paused = type === 'snapshot' && event.paused;
    const job: Job = {
      session,
      utterance: id,
      audio: event.audio.subarray(from),
      pauses: pausesAfter(from, event.pauses),
      final: type === 'end',
      paused,
      at,
    };
    session.speakers?.listen(job.audio, job.pauses, type === 'end' || paused);
    job.cut = session.speakers?.change(job.audio, job.pauses)?.samples;
    session.latest = job;
    this.#queue.add(job);
  }

  /** It takes a moment to recognise a voice. So perhaps somebody else has gone on after a pause, and only shows now. */
  #lookForOthers(session: Session): void {
    const { latest } = session;
    if (!latest || !session.open.has(latest.utterance)) return; // it is finished
    const cut = session.speakers!.change(latest.audio, latest.pauses)?.samples;
    if (cut === undefined || cut === latest.cut) return;
    session.latest = { ...latest, cut };
    this.#queue.add(session.latest);
  }

  #written(job: Job, reading: Reading | null): void {
    const { session, utterance, audio, pauses, final, at } = job;
    const { until, rest, ...text } = reading ?? {};
    // If it has ended in the meantime, everything will be there again when it is transcribed for the last time.
    const { part } = session;
    if (until && (final || part?.id === utterance)) {
      const before = pauses.filter(({ samples }) => samples <= until.samples);
      const next: Job = {
        ...job,
        utterance: newId(session),
        audio: audio.subarray(until.samples),
        pauses: pausesAfter(until.samples, pauses),
        at: at + Math.round((duration(until.samples, before) / SAMPLE_RATE) * 1000),
      };
      next.cut = session.speakers?.change(next.audio, next.pauses)?.samples;
      this.#show({ ...job, audio: audio.subarray(0, until.samples), pauses: before.slice(0, -1), final: true }, text);
      session.open.set(next.utterance, new Sentences(final && rest ? [next.audio.length, rest] : undefined));
      if (final) this.#queue.addRest(next);
      else {
        const from = part!.from + until.samples;
        session.part = { id: next.utterance, utterance: part!.utterance, from, at: next.at };
        session.detector!.postMessage({ utterance: part!.utterance, samples: from } satisfies Cut);
        this.#queue.forgetInterim(); // a newer one is on its way
        this.#show(next, rest);
      }
    } else if (!until) this.#show(job, text);
    this.#reportOn();
  }

  #show({ session, utterance, audio, pauses, final, at }: Job, { text = '', heard, doubts = [] }: Partial<Transcript> = {}): void {
    if (!session.open.has(utterance)) return; // this version took longer than the last one
    const lang = heard?.language ?? session.pair[0]; // which does not matter without a text
    // The first words come a little later rather than in the wrong language.
    const tooEarly = !final && heard && !heard.clear && audio.length < UNCLEAR_SAMPLES;
    if (final) session.open.delete(utterance);
    if (final && text) {
      session.before = lang;
      session.onSound(utterance, audio, doubts);
      if (session === this.#session && audio.length > TELEPHONE_SAMPLES) {
        this.#telephone = isTelephone(audio) ? this.#telephone + 1 : 0;
      }
    }
    const voice = session.speakers?.who(audio, pauses, final && text ? utterance : undefined);
    if (final || (text && !tooEarly)) session.onCaption({ id: utterance, text, final, lang, at, voice });
  }

  async #decode(job: Job): Promise<Reading | null> {
    const { session, utterance, audio, pauses, final, paused } = job;
    const sentences = session.open.get(utterance) ?? new Sentences();
    session.open.set(utterance, sentences);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const recognizer = await session.recognizer.catch(() => null);
      if (!recognizer) return null;
      try {
        job.decoded = 0;
        const hear: Hear = (part, draft, before = session.before) => {
          job.decoded! += part.length;
          return recognizer.transcribe(part, session.pair, { before, terms: session.terms(), names: session.names(), draft });
        };
        const show = (soFar: Transcript) => !job.final && this.#show(job, soFar);
        const cut = pauses.find(({ samples }) => samples === job.cut);
        const piece = { audio, pauses, draft: !final && !paused, hurry: recognizer.milliseconds > SLOW_MS, cut };
        const reading = await sentences.read(piece, hear, show);
        const { text } = reading;
        if (session === this.#session && (text || audio.length >= UNCLEAR_SAMPLES)) this.#unclear = !text;
        return reading;
      } catch (error) {
        console.warn(`${recognizer.plan.name} stopped working.`, error);
        this.#discard(recognizer);
        if (session !== this.#session) return null;
        this.#active = null;
        session.recognizer = this.#bestModel(session);
        session.recognizer.then(
          (replacement) => {
            if (session !== this.#session) return;
            this.#active = replacement;
            this.#reportOn();
          },
          (reason) => this.#fail(session, explain(reason)),
        );
      }
    }
    return null;
  }

  #discard(recognizer: Recognizer): void {
    recognizer.close();
    const { plan } = recognizer;
    if (this.#loaded !== recognizer) return;
    this.#loaded = null;
    this.#stopped = plan;
    // Anything can go wrong once, such as a laptop waking from sleep.
    if (this.#crashedOnce.has(plan)) this.#avoid.set(plan, `${onDevice(plan)} stopped working twice.`);
    this.#crashedOnce.add(plan);
  }

  /** The first model in the list that works here at a usable speed. */
  async #bestModel({ pair, wish, abort: { signal } }: Session): Promise<Recognizer> {
    const plans = plansFor(pair, wish, await thisDevice());
    const last = plans.at(-1)!;
    const lastPicked = plans.findLast((plan) => plan.model === wish.model);
    let problem: unknown;
    const use = (recognizer: Recognizer) => {
      const better = plans.slice(0, plans.indexOf(recognizer.plan));
      const reasons = better.flatMap((plan) => this.#avoid.get(plan) ?? this.#missing.get(plan) ?? []);
      const stopped = this.#stopped && this.#stopped !== recognizer.plan ? [`${onDevice(this.#stopped)} stopped working.`] : [];
      this.#problem = (reasons.length ? reasons : stopped).join(' ');
      return recognizer;
    };
    let megabytes = Infinity;
    // The last one gets a second chance. In rare cases a browser locks up while starting a model.
    for (const plan of [...plans, last]) {
      if (this.#avoid.has(plan) && plan !== last) continue;
      if (plan.megabytes >= megabytes) continue; // than one that this connection was too weak for
      try {
        const recognizer = this.#loaded?.plan === plan ? this.#loaded : await this.#load(plan, signal);
        signal.throwIfAborted(); // then it is up to the next session what to do with this model
        // Someone who picked a slow model on purpose gets it, if there is no faster way to run it.
        const enough = recognizer.milliseconds < TOO_SLOW_MS;
        rememberSpeed(plan.id, recognizer.milliseconds, enough);
        if (enough || plan === lastPicked || plan === last) return use(recognizer);
        this.#avoid.set(plan, describeSlowness(plan, recognizer.milliseconds));
        console.info(this.#avoid.get(plan));
        this.#loaded = null;
        recognizer.close();
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn(`${plan.name} could not be started.`, error);
        const why = `${onDevice(plan)} could not be started: ${sentence((error as Error).message)}`;
        if (error instanceof Unreachable) this.#missing.set(plan, why);
        else this.#avoid.set(plan, why);
        if (error instanceof Unreachable) megabytes = plan.megabytes;
        problem = error;
      }
    }
    this.#avoid.clear(); // nothing works, so it is probably the network: next time, try them all again
    throw problem;
  }

  async #load(plan: Plan, signal: AbortSignal): Promise<Recognizer> {
    signal.throwIfAborted(); // before reporting anything
    const report = (news: LoadingNews = {}) => {
      if (!this.#active) this.#events.status({ state: 'starting', step: 'model', plan, ...news });
    };
    report();
    this.#loaded?.close();
    this.#loaded = null;
    if (this.#loading?.plan !== plan) {
      this.#loading?.close();
      this.#loading = new Recognizer(plan, report);
    }
    const recognizer = this.#loading;
    try {
      await recognizer.ready;
      this.#loaded = recognizer;
      return recognizer;
    } finally {
      if (this.#loading === recognizer) this.#loading = null;
    }
  }

  #reportOn(): void {
    if (!this.#active) return;
    const { plan, milliseconds } = this.#active;
    this.#events.status({
      state: 'on',
      plan,
      milliseconds,
      speaking: this.#speaking,
      behind: this.#queue.backlog >= BEHIND,
      silent: this.#silent,
      unclear: this.#unclear,
      telephone: this.#telephone > 1,
      paused: this.#paused,
      problem: this.#problem,
      microphone: this.#microphone,
    });
  }
}

const newId = (session: Session) => `${session.id}-${++session.count}`;

const pausesAfter = (from: number, pauses: readonly Pause[]): Pause[] =>
  pauses.flatMap(({ samples, quiet }) => (samples > from ? [{ samples: samples - from, quiet }] : []));

const isFirefox = navigator.userAgent.includes('Firefox');
const isMac = navigator.userAgent.includes('Macintosh');
const isMacSafari = isMac && navigator.vendor?.startsWith('Apple');

async function openMicrophone(deviceId?: string): Promise<MediaStream> {
  if (!navigator.mediaDevices) throw new Error('browsers only allow the microphone on https:// pages and on localhost.');
  // Audio interfaces have several inputs, and the microphone can be the second. Firefox on a Mac only listens to the first
  // if a page asks for one, and gets stuck if it asks for two with echo cancellation. Other browsers mix them.
  if (isFirefox && isMac) {
    const stream = await openUntouched(deviceId);
    if (stream.getAudioTracks()[0]!.getSettings().channelCount! > 1) return stream;
    stopTracks(stream);
  }
  return navigator.mediaDevices.getUserMedia({
    // Speech models cope with noise better than with what noise suppression does to a voice.
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true, deviceId },
  });
}

/** With all inputs of the device, which the page then mixes. */
const openUntouched = (deviceId?: string): Promise<MediaStream> =>
  navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 2, echoCancellation: false, noiseSuppression: false, autoGainControl: false, deviceId },
  });

/**
 * With echo cancellation, Safari gets nothing but zeros from some audio interfaces. Real microphones always have a little
 * noise, so this usually only takes a moment.
 */
async function isSilent(microphone: MediaStream, context: AudioContext): Promise<boolean> {
  const source = context.createMediaStreamSource(microphone);
  const analyser = context.createAnalyser();
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const end = performance.now() + NO_NOISE_MS;
  let silent = true;
  while (silent && performance.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    analyser.getFloatTimeDomainData(samples);
    silent = samples.every((sample) => sample === 0);
  }
  source.disconnect();
  return silent && context.state === 'running';
}

const stopTracks = (stream: MediaStream) => stream.getTracks().forEach((track) => track.stop());

function explain(error: unknown): string {
  const { name, message } = error as Error;
  switch (name) {
    case 'NotAllowedError':
      return 'The microphone is blocked. Allow it in the address bar or in your system settings, then try again.';
    case 'NotFoundError':
      return 'No microphone was found.';
    case 'NotReadableError':
      return 'The microphone is in use by another app.';
    default:
      return `Captioning could not start: ${sentence(message)}`;
  }
}

const sentence = (text: string) => text.replace(/\.?$/, '.');
