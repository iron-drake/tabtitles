// A page that takes up more memory than a phone allows is closed without a word, and then opened again. All it can do is
// remember which speech model it was using, and use another one from then on.

/** In the storage of this tab, which outlives a crash. */
const IN_USE = 'model-in-use';
const CRASHED = 'crashed-models';

/** Call this with the model that is in use, or without one. */
export function nowUsing(model?: string): void {
  // Phones also close pages in the background, which says nothing about the model.
  if (model && !document.hidden) sessionStorage.setItem(IN_USE, model);
  else sessionStorage.removeItem(IN_USE);
}

/** Those that have crashed this page before. */
export const crashedModels = (): string[] => sessionStorage.getItem(CRASHED)?.split(' ') ?? [];

/** Call this when the page opens. Returns the model that it was using when it crashed, if it did. */
export function noticeCrash(): string | undefined {
  const model = sessionStorage.getItem(IN_USE);
  nowUsing();
  const [visit] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  // Safari opens a crashed page as if somebody had gone back to it. In Chrome, that is what a copy of a tab looks like,
  // which has a copy of this storage.
  const isBack = visit?.type === 'reload' || (visit?.type === 'back_forward' && navigator.vendor.startsWith('Apple'));
  if (!model || !isBack) return undefined;
  sessionStorage.setItem(CRASHED, [...crashedModels(), model].join(' '));
  return model;
}
