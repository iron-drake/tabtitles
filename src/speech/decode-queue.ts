// Decides what the speech model works on next. It can only do one thing at a time and may be slower
// than the person talking, so finished utterances come first and outdated interim work is dropped.

import { join } from './segmenter.ts';
import { LONG_SAMPLES } from './sentences.ts';

export interface DecodeJob {
  utterance: string;
  audio: Float32Array;
  final: boolean;
  /** Speech has paused, so this is probably the whole utterance. */
  paused?: boolean;
  /** After so many samples, somebody else has gone on. */
  cut?: number;
  /** How much audio was transcribed for it, if not just its own once. */
  decoded?: number;
}

/** If a decode takes this long, only pauses are worth an interim caption. */
const SLOW_MS = 2000;

export class DecodeQueue<Job extends DecodeJob, Result> {
  /** Resolves to null if the audio could not be transcribed. Must not reject. */
  #decode: (job: Job) => Promise<Result | null>;
  /** Null if there is nothing to show for it. */
  #emit: (job: Job, result: Result | null) => void;
  /** Whether the audio of `b` may be transcribed together with `a`, which came before it. */
  #joinable: (a: Job, b: Job) => boolean;
  #now: () => number;

  #running: Job | null = null;
  #finals: Job[] = [];
  /** Utterances whose audio was added to another one, by the id of that one. */
  #joined = new Map<string, Job[]>();
  /** The newest one after a pause. The next words build on it, so it is worth waiting for. */
  #paused: Job | null = null;
  #interim: Job | null = null;
  /** The newest finished job, in case its audio turns out to have been the whole utterance. */
  #last: { job: Job; result: Result | null } | null = null;
  /** For every sample, the last time. */
  #pace = 0;
  #restUntil = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    decode: (job: Job) => Promise<Result | null>,
    emit: (job: Job, result: Result | null) => void,
    joinable: (a: Job, b: Job) => boolean,
    now: () => number = () => performance.now(),
  ) {
    this.#decode = decode;
    this.#emit = emit;
    this.#joinable = joinable;
    this.#now = now;
  }

  add(job: Job): void {
    if (!job.final) {
      if (!job.paused && this.#expectedMs(job) > SLOW_MS) return;
      if (job.paused) this.#paused = job;
      this.#interim = job.paused ? null : job; // whatever was waiting is now out of date
    } else {
      if (this.#interim?.utterance === job.utterance) this.#interim = null;
      if (this.#paused?.utterance === job.utterance) this.#paused = null;
      // The pause before an utterance ends is long enough to decode it. If that already happened,
      // or is happening now, there is nothing left to do.
      if (this.#running && isThorough(this.#running) && sameAudio(this.#running, job)) {
        this.#running = job;
        return;
      }
      if (this.#last && isThorough(this.#last.job) && sameAudio(this.#last.job, job)) {
        this.#emit(job, this.#last.result);
        return;
      }
      this.#addFinal(job);
    }
    void this.#next();
  }

  /**
   * One long clip takes less time than several short ones. So a device that is too slow catches up by
   * transcribing everything that is waiting in one go. The text then appears in the first caption and
   * the others disappear.
   */
  #addFinal(job: Job): void {
    const waiting = this.#finals.at(-1);
    if (!waiting || !this.#joinable(waiting, job)) {
      this.#finals.push(job);
      return;
    }
    this.#finals[this.#finals.length - 1] = { ...waiting, audio: join([waiting.audio, job.audio]) };
    this.#joined.set(waiting.utterance, [...(this.#joined.get(waiting.utterance) ?? []), job]);
  }

  /** Twice the audio takes about twice the time. But for the live text of a long sentence, only its end is transcribed. */
  #expectedMs({ audio }: Job): number {
    return this.#pace * Math.min(audio.length, LONG_SAMPLES);
  }

  /** The rest of an utterance of which the beginning is finished. Nothing that waits is older. */
  addRest(job: Job): void {
    this.#finals.unshift(job);
    void this.#next();
  }

  /** What is waiting belongs to an utterance that ends earlier than it seemed. */
  forgetInterim(): void {
    this.#paused = this.#interim = null;
  }

  /** Finished utterances still waiting for their text, including the one being decoded. */
  get backlog(): number {
    const joined = [...this.#joined.values()].reduce((sum, jobs) => sum + jobs.length, 0);
    return this.#finals.length + joined + (this.#running?.final ? 1 : 0);
  }

  async #next(): Promise<void> {
    if (this.#running) return;
    let job = this.#finals.shift() ?? this.#paused;
    if (job === this.#paused) this.#paused = null;
    if (!job && this.#interim) {
      // On a slow device, rest between interim decodes so that a final never has to wait long.
      const wait = this.#restUntil - this.#now();
      if (wait > 0) {
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => void this.#next(), wait);
        return;
      }
      job = this.#interim;
      this.#interim = null;
    }
    if (!job) return;

    this.#running = job;
    const started = job;
    const startedAt = this.#now();
    const soFar = this.#last?.job.utterance === job.utterance ? this.#last.result : null;
    const result = (await this.#decode(job)) ?? soFar;
    const finishedAt = this.#now();
    this.#pace = (finishedAt - startedAt) / (started.decoded || started.audio.length);
    if (!isThorough(started)) this.#restUntil = finishedAt + (finishedAt - startedAt) / 2;
    job = this.#running; // may have become the final version of the same audio meanwhile
    this.#running = null;
    this.#last = { job, result };
    this.#emit(job, result);
    if (job.final) {
      for (const other of this.#joined.get(job.utterance) ?? []) this.#emit(other, null);
      this.#joined.delete(job.utterance);
    }
    void this.#next();
  }
}

/** While somebody is still talking, a model may write with less effort. */
const isThorough = ({ final, paused }: DecodeJob) => final || !!paused;
const sameAudio = (a: DecodeJob, b: DecodeJob) =>
  a.utterance === b.utterance && a.audio.length === b.audio.length && a.cut === b.cut;
