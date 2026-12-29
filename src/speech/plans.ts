// Which speech model runs where. Sizes are what the browser downloads the first time.

import type { Language, Pair } from '../../shared/languages.ts';
import { crashedModels } from './crashes.ts';

/** All plans, best first. */
export const PLANS = ['nanoGpu', 'nanoCpu', 'tinyGpu', 'tiny'] as const;
export type PlanId = (typeof PLANS)[number];

/** What people can pick. */
export const MODELS = ['cohere', 'tiny'] as const;
export type Model = (typeof MODELS)[number];
export interface Wish {
  model: 'auto' | Model;
  /** Use the GPU, if there is one. */
  gpu: boolean;
}

export interface Plan {
  id: PlanId;
  model: Model;
  name: string;
  megabytes: number;
  usesGpu: boolean;
  /** The languages it knows, if not all that the app offers. */
  languages?: readonly Language[];
  /** What TinyASR needs for the two languages of a room. */
  packs?: readonly Pack[];
}

/** TinyASR consists of small models for a few languages each. */
export interface Pack {
  name: string;
  megabytes: number;
  languages: readonly Language[];
}

const COHERE_NANO = {
  model: 'cohere' as const,
  name: 'Cohere Transcribe 2 Nano',
  megabytes: 264,
  languages: ['en', 'ar', 'de', 'el', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh'] as Language[],
};
const NANO_GPU: Plan = { id: 'nanoGpu', ...COHERE_NANO, usesGpu: true };
const NANO_CPU: Plan = { id: 'nanoCpu', ...COHERE_NANO, usesGpu: false };

const pack = (name: string, megabytes: number, ...languages: Language[]): Pack => ({ name, megabytes, languages });
/** There are others with English, but they make more mistakes in it. */
const PACKS = [
  pack('en-ru-uk', 33.4, 'en', 'ru', 'uk'),
  pack('en-es-it-pt', 32.2, 'es', 'it', 'pt'),
  pack('fr-de', 32.3, 'fr', 'de'),
  pack('nl-sv-no-da-is-af', 38.3, 'nl', 'sv', 'no', 'da'),
  pack('pl-cs-sk', 31.8, 'pl', 'cs'),
  pack('hu-fi-et', 37.8, 'hu', 'fi'),
  pack('ro-sq', 36.8, 'ro'),
  pack('el', 35.8, 'el'),
  pack('tr-az', 31.3, 'tr'),
  pack('ar', 31.3, 'ar'),
  pack('hi-mr-ur', 31.8, 'hi'),
  pack('id-ms', 31.3, 'id'),
  pack('th-lo', 36.8, 'th'),
  pack('vi', 36.8, 'vi'),
  pack('zh', 37.2, 'zh'),
  pack('ko', 37.8, 'ko'),
  pack('ja', 38.8, 'ja'),
];
/** Finds out which language it hears. */
const DETECTOR_MEGABYTES = 3.9;

const tinyPlans = new Map<string, Plan>();

/** Always the same object for the same files, so that they are not loaded again. */
function tiny(pair: Pair, id: 'tinyGpu' | 'tiny'): Plan {
  const packs = PACKS.filter(({ languages }) => pair.some((language) => languages.includes(language)));
  const key = [id, ...packs.map(({ name }) => name)].join();
  const megabytes = Math.round(packs.reduce((sum, each) => sum + each.megabytes, DETECTOR_MEGABYTES));
  const plan: Plan = tinyPlans.get(key) ?? { id, model: 'tiny', name: 'TinyASR', megabytes, usesGpu: id === 'tinyGpu', packs };
  tinyPlans.set(key, plan);
  return plan;
}

export const planOf = (id: PlanId, pair: Pair): Plan =>
  id === 'nanoGpu' ? NANO_GPU : id === 'nanoCpu' ? NANO_CPU : tiny(pair, id);

export const onDevice = (plan: Plan) => `${plan.name} on your ${plan.usesGpu ? 'GPU' : 'CPU'}`;

export const describeSlowness = (plan: Plan, milliseconds: number) =>
  `${onDevice(plan)} is too slow: ${(milliseconds / 1000).toFixed(1)} s per phrase.`;

export interface Device {
  /** Has a GPU that this page can use. */
  gpu: boolean;
  /** Its browser can also run Cohere's model there, which takes a newer one. */
  gpuForCohere: boolean;
  /** Why not, in words for the person who expected their GPU to be used. */
  noGpu?: string;
  /** Has little memory for a web page. An iPhone closes one that uses 2 GB, counting the GPU's share. */
  phone: boolean;
  /** Those that this page crashed with, probably because of their size. */
  crashed: readonly PlanId[];
  /** Those that were too slow here, and how many milliseconds they needed for a phrase. */
  tooSlow: Partial<Record<PlanId, number>>;
}

/** What to try, best first. The last one runs on any device. */
export function plansFor(pair: Pair, { model, gpu }: Wish, device: Device): Plan[] {
  const last = tiny(pair, 'tiny');
  if (device.crashed.length) return [last];
  const onGpu = tiny(pair, 'tinyGpu');
  const tinies = gpu && device.gpu && !device.tooSlow.tinyGpu ? [onGpu, last] : [last];
  const knowsBoth = pair.every((language) => COHERE_NANO.languages.includes(language));
  if (!knowsBoth || model === 'tiny') return tinies;
  const usable = gpu && device.gpuForCohere ? [NANO_GPU, NANO_CPU] : [NANO_CPU];
  const quick = usable.filter(({ id }) => !device.tooSlow[id]);
  // For a phone, it is probably too large.
  if (model === 'auto') return [...(device.phone ? [] : quick), ...tinies];
  // Someone who picked it on purpose gets it, however slow it is.
  const [leastSlow] = usable.toSorted((a, b) => (device.tooSlow[a.id] ?? 0) - (device.tooSlow[b.id] ?? 0));
  const picked = quick.length ? quick : [leastSlow!];
  return [...(device.phone ? picked.slice(0, 1) : picked), ...tinies]; // a phone may not survive a second attempt
}

export const isPhone = () => /iPhone|Android.+Mobile/.test(navigator.userAgent);

export async function thisDevice(): Promise<Device> {
  const gpu = await hasGpu();
  const noGpu = gpuProblem(gpu);
  return {
    gpu,
    gpuForCohere: !noGpu,
    noGpu,
    phone: isPhone(),
    // These can change while the page is open.
    get crashed() {
      return PLANS.filter((id) => crashedModels().includes(id));
    },
    get tooSlow() {
      return slowModels();
    },
  };
}

/** In the storage of the browser. Otherwise it would load a large model on every visit only to find out the same again. */
const TOO_SLOW = 'slow-models';
const slowModels = (): Device['tooSlow'] => JSON.parse(localStorage.getItem(TOO_SLOW) ?? '{}');

export function rememberSpeed(id: PlanId, milliseconds: number, enough: boolean): void {
  const { [id]: _, ...others } = slowModels();
  localStorage.setItem(TOO_SLOW, JSON.stringify(enough ? others : { ...others, [id]: Math.round(milliseconds) }));
}

/** The computer may only have been busy. */
export function forgetSpeeds(model: Model): void {
  const others = Object.entries(slowModels()).filter(([id]) => (id.startsWith('tiny') ? 'tiny' : 'cohere') !== model);
  localStorage.setItem(TOO_SLOW, JSON.stringify(Object.fromEntries(others)));
}

async function hasGpu(): Promise<boolean> {
  if (!isSecureContext || !navigator.gpu) return false;
  const adapter = await Promise.race([
    navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null),
    new Promise<null>((resolve) => setTimeout(resolve, 5000, null)), // some drivers never answer
  ]);
  // A "fallback adapter" imitates a GPU on the CPU, which is slower than WebAssembly.
  return !!adapter && !adapter.info?.isFallbackAdapter;
}

/** Why Cohere's model cannot use the GPU. */
function gpuProblem(hasGpu: boolean): string | undefined {
  if (!isSecureContext) return 'Browsers only let https:// pages and localhost use the GPU.';
  // Its runtime waits for the GPU with JavaScript Promise Integration: Chrome 137, Firefox 153, Safari 27.
  // The build for older browsers is much larger and has crashed iPhones, so those use the CPU.
  if (!navigator.gpu || !('Suspending' in WebAssembly)) {
    return 'This browser cannot use your GPU for this. Try updating it, or the newest Chrome or Edge.';
  }
  if (hasGpu) return undefined;
  return (
    'The browser found no GPU that it can use. Check that graphics acceleration is turned on in its settings. ' +
    'On Linux, it may not support yours yet.'
  );
}
