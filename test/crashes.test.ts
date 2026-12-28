import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crashedModels, noticeCrash, nowUsing } from '../src/speech/crashes.ts';

test('a page that crashed knows which model it was using, but does not suspect one without a reason', () => {
  const stored = new Map<string, string>();
  const visit = { type: 'reload' };
  const browser = {
    document: { hidden: false },
    navigator: { vendor: 'Google Inc.' },
    performance: { getEntriesByType: () => [visit] },
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  };
  for (const [name, value] of Object.entries(browser)) Object.defineProperty(globalThis, name, { value, configurable: true });

  assert.equal(noticeCrash(), undefined);
  assert.deepEqual(crashedModels(), []);

  nowUsing('small');
  nowUsing(); // the microphone was turned off, or the page was closed properly
  assert.equal(noticeCrash(), undefined);

  browser.document.hidden = true;
  nowUsing('small');
  assert.equal(noticeCrash(), undefined);
  browser.document.hidden = false;

  nowUsing('small');
  assert.equal(noticeCrash(), 'small');
  assert.equal(noticeCrash(), undefined, 'only once');
  nowUsing('base');
  assert.equal(noticeCrash(), 'base');
  assert.deepEqual(crashedModels(), ['small', 'base']);

  visit.type = 'back_forward';
  nowUsing('nano');
  assert.equal(noticeCrash(), undefined, 'a copy of a tab in Chrome');
  browser.navigator.vendor = 'Apple Computer, Inc.';
  nowUsing('nano');
  assert.equal(noticeCrash(), 'nano');
  visit.type = 'navigate';
  nowUsing('nano');
  assert.equal(noticeCrash(), undefined);
});
