// Finds the best speech model that works on this device, and keeps it. Everything that the page listens to shares it,
// because it takes up a lot of memory.

import type { Pair } from '../../shared/languages.ts';
import { Unreachable } from '../steady-fetch.ts';
import type { Change } from './changes.ts';
import { describeSlowness, onDevice, plansFor, rememberSpeed, thisDevice, type Plan, type Wish } from './plans.ts';
import { Recognizer, type LoadingNews } from './recognizer.ts';
import type { Doubt } from './serve.ts';

/** Needing longer than this for a 3 s clip is too slow for live captions. */
const TOO_SLOW_MS = 2000;

/** Of somebody who waits for a model or uses it, until `signal` is aborted. */
export interface Need {
  pair: Pair;
  wish: Wish;
  signal: AbortSignal;
  /** Told about the model that they are waiting for. */
  loading(news: LoadingModel): void;
}
export type LoadingModel = { plan: Plan } & LoadingNews;

/** For everyone who wants the same. */
interface Search {
  wanted: string;
  needs: Set<Need>;
  isOver: boolean;
  found: Promise<Recognizer>;
}

export class Models {
  /** Why no better one is used, if one was tried. */
  problem = '';
  #search: Search | undefined;
  /** Stays, so that turning the microphone on again is instant. But only one, because phones have little memory. */
  #loaded: Recognizer | null = null;
  #loading: Recognizer | null = null;
  /** The last that is known about it. */
  #news: LoadingModel | undefined;
  #crashedOnce = new Set<Plan>();
  /** Too slow here, does not work at all, or crashed twice, in words for people who wonder why it is not used. */
  #avoid = new Map<Plan, string>();
  /** Those that could not be downloaded this time. */
  #missing = new Map<Plan, string>();
  /** It was in use until something happened to it, for example to the GPU. */
  #stopped: Plan | undefined;

  /** What did not work gets another chance when somebody begins to listen, unless that could stop somebody else. */
  forgive(wish: Wish): void {
    if (this.#search?.needs.size) return;
    for (const plan of this.#avoid.keys()) if (plan.model === wish.model) this.#avoid.delete(plan); // picked on purpose
    this.#missing.clear();
    this.#stopped = undefined;
  }

  /** The first model in the list that works here at a usable speed, or the one that somebody else uses already. */
  async find(need: Need): Promise<Recognizer> {
    const { pair, wish, signal } = need;
    const wanted = JSON.stringify([pair, wish]);
    let search = this.#search;
    if (search?.wanted === wanted && (search.needs.size || !search.isOver)) {
      search.needs.add(need);
      if (!search.isOver && this.#news) need.loading(this.#news);
    } else search = this.#begin(need, wanted);
    const { needs, found } = search;
    signal.addEventListener('abort', () => needs.delete(need));
    const recognizer = await found;
    signal.throwIfAborted();
    return recognizer;
  }

  #begin(need: Need, wanted: string): Search {
    const search: Search = { wanted, needs: new Set([need]), isOver: false, found: undefined! };
    this.#search = search;
    search.found = this.#best(need, search);
    search.found.then(
      () => (search.isOver = true),
      () => this.#search === search && (this.#search = undefined),
    );
    return search;
  }

  /** Call when somebody has stopped listening. Others may still be waiting. */
  stopLoading(): void {
    if (this.#search?.needs.size) return;
    this.#search = undefined;
    this.#loading?.close();
    this.#loading = null;
  }

  /** It does not work any more. */
  discard(recognizer: Recognizer): void {
    recognizer.close();
    const { plan } = recognizer;
    if (this.#loaded !== recognizer) return; // somebody else was faster
    this.#loaded = null;
    this.#search = undefined;
    this.#stopped = plan;
    // Anything can go wrong once, such as a laptop waking from sleep.
    if (this.#crashedOnce.has(plan)) this.#avoid.set(plan, `${onDevice(plan)} stopped working twice.`);
    this.#crashedOnce.add(plan);
  }

  /** What else somebody could have said in a part of a caption. Nothing if there is no model at the moment that can tell. */
  async reconsider(samples: Float32Array, pair: Pair, doubt: Doubt): Promise<Change[]> {
    const recognizer = this.#loaded;
    try {
      return (await recognizer?.reconsider(samples, pair, doubt)) ?? [];
    } catch (error) {
      console.warn(`${recognizer!.plan.name} stopped working.`, error);
      this.discard(recognizer!);
      return [];
    }
  }

  async #best({ pair, wish }: Need, search: Search): Promise<Recognizer> {
    /** Otherwise it is up to the next search what to do with a model. */
    const checkWanted = () => {
      if (this.#search !== search || !search.needs.size) throw new Error('nobody needs a speech model any more.');
    };
    const plans = plansFor(pair, wish, await thisDevice());
    const last = plans.at(-1)!;
    const lastPicked = plans.findLast((plan) => plan.model === wish.model);
    let problem: unknown;
    const use = (recognizer: Recognizer) => {
      const better = plans.slice(0, plans.indexOf(recognizer.plan));
      const reasons = better.flatMap((plan) => this.#avoid.get(plan) ?? this.#missing.get(plan) ?? []);
      const stopped = this.#stopped && this.#stopped !== recognizer.plan ? [`${onDevice(this.#stopped)} stopped working.`] : [];
      this.problem = (reasons.length ? reasons : stopped).join(' ');
      return recognizer;
    };
    let megabytes = Infinity;
    // The last one gets a second chance. In rare cases a browser locks up while starting a model.
    for (const plan of [...plans, last]) {
      if (this.#avoid.has(plan) && plan !== last) continue;
      if (plan.megabytes >= megabytes) continue; // than one that this connection was too weak for
      checkWanted(); // before reporting anything
      try {
        const recognizer = this.#loaded?.plan === plan ? this.#loaded : await this.#load(plan);
        checkWanted();
        // Someone who picked a slow model on purpose gets it, if there is no faster way to run it.
        const enough = recognizer.milliseconds < TOO_SLOW_MS;
        rememberSpeed(plan.id, recognizer.milliseconds, enough);
        if (enough || plan === lastPicked || plan === last) return use(recognizer);
        this.#avoid.set(plan, describeSlowness(plan, recognizer.milliseconds));
        console.info(this.#avoid.get(plan));
        this.#loaded = null;
        recognizer.close();
      } catch (error) {
        checkWanted();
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

  async #load(plan: Plan): Promise<Recognizer> {
    const report = (news: LoadingNews = {}) => {
      this.#news = { plan, ...news };
      for (const need of this.#search?.needs ?? []) need.loading(this.#news);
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
}

export const sentence = (text: string) => text.replace(/\.?$/, '.');
