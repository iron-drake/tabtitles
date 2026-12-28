// Which speech model runs where. Sizes are what the browser downloads the first time.

import type { Language, Pair } from '../../shared/languages.ts';
import { canTellApart } from '../languages.ts';
import { crashedModels } from './crashes.ts';

export const MODELS = ['nanoGpu', 'nanoCpu', 'tiny'] as const;
export type Model = (typeof MODELS)[number];
export type ModelChoice = 'auto' | Model;

export interface Plan {
  id: Model;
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
  name: 'Cohere Transcribe 2 Nano',
  megabytes: 547,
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
function tiny(pair: Pair): Plan {
  const packs = PACKS.filter(({ languages }) => pair.some((language) => languages.includes(language)));
  const files = packs.map(({ name }) => name).join();
  const megabytes = Math.round(packs.reduce((sum, each) => sum + each.megabytes, DETECTOR_MEGABYTES));
  const plan: Plan = tinyPlans.get(files) ?? { id: 'tiny', name: 'TinyASR', megabytes, usesGpu: false, packs };
  tinyPlans.set(files, plan);
  return plan;
}

export const planOf = (model: Model, pair: Pair): Plan =>
  model === 'tiny' ? tiny(pair) : model === 'nanoGpu' ? NANO_GPU : NANO_CPU;

export const onDevice = (plan: Plan) => `${plan.name} on your ${plan.usesGpu ? 'GPU' : 'CPU'}`;

export const describeSlowness = (plan: Plan, milliseconds: number) =>
  `${onDevice(plan)} is too slow: ${(milliseconds / 1000).toFixed(1)} s per phrase.`;

export interface Device {
  gpu: boolean;
  /** Why not, in words for the person who expected their GPU to be used. */
  noGpu?: string;
  /** Has little memory for a web page. An iPhone closes one that uses 2 GB, counting the GPU's share. */
  phone: boolean;
  /** Models that this page crashed with, probably because of their size. */
  crashed: readonly Model[];
  /** Models that were too slow here, and how many milliseconds they needed for a phrase. */
  tooSlow: Partial<Record<Model, number>>;
}

/** Models to try, best first. The last one runs on any device. All of them can tell the two languages apart. */
export function plansFor(pair: Pair, choice: ModelChoice, device: Device): Plan[] {
  // Cohere's model does not say which of the two it hears, but the letters of its text can show it.
  const knowsBoth = pair.every((language) => COHERE_NANO.languages.includes(language)) && canTellApart(pair);
  if (!knowsBoth || device.crashed.length || choice === 'tiny') return [tiny(pair)];
  const nano = [NANO_GPU, NANO_CPU].filter((plan) => device.gpu || !plan.usesGpu);
  const picked = nano.filter((plan) => plan.id === choice);
  // For a phone, it is probably too large.
  const others = device.phone ? [] : nano.filter((plan) => !device.tooSlow[plan.id]);
  return [...new Set([...picked, ...others, tiny(pair)])];
}

export const isPhone = () => /iPhone|Android.+Mobile/.test(navigator.userAgent);

export async function thisDevice(): Promise<Device> {
  const noGpu = await gpuProblem();
  return {
    gpu: !noGpu,
    noGpu,
    phone: isPhone(),
    // These can change while the page is open.
    get crashed() {
      return MODELS.filter((model) => crashedModels().includes(model));
    },
    get tooSlow() {
      return slowModels();
    },
  };
}

/** In the storage of the browser. Otherwise it would load a large model on every visit only to find out the same again. */
const TOO_SLOW = 'slow-models';
const slowModels = (): Device['tooSlow'] => JSON.parse(localStorage.getItem(TOO_SLOW) ?? '{}');

export function rememberSpeed(model: Model, milliseconds: number, enough: boolean): void {
  const { [model]: _, ...others } = slowModels();
  localStorage.setItem(TOO_SLOW, JSON.stringify(enough ? others : { ...others, [model]: Math.round(milliseconds) }));
}

async function gpuProblem(): Promise<string | undefined> {
  if (!isSecureContext) return 'Browsers only let https:// pages and localhost use the GPU.';
  // The runtime waits for the GPU with JavaScript Promise Integration: Chrome 137, Firefox 153, Safari 27.
  // The build for older browsers is much larger and has crashed iPhones, so those use the CPU.
  if (!navigator.gpu || !('Suspending' in WebAssembly)) {
    return 'This browser cannot use your GPU for this. Try updating it, or the newest Chrome or Edge.';
  }
  const adapter = await Promise.race([
    navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null),
    new Promise<null>((resolve) => setTimeout(resolve, 5000, null)), // some drivers never answer
  ]);
  // A "fallback adapter" imitates a GPU on the CPU, which is slower than WebAssembly.
  if (adapter && !adapter.info.isFallbackAdapter) return undefined;
  return (
    'The browser found no GPU that it can use. Check that graphics acceleration is turned on in its settings. ' +
    'On Linux, it may not support yours yet.'
  );
}
