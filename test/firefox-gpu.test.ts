// The way around Firefox's waiting, with a pretended GPU.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { keepFirefoxLooking } from '../src/speech/firefox-gpu.ts';

test('while a page waits for a result, the GPU gets something to do, so that Firefox looks', async () => {
  let finish = () => {};
  class GPUBuffer {
    mapAsync = undefined as unknown as () => Promise<void>;
  }
  delete (GPUBuffer as { prototype: Partial<GPUBuffer> }).prototype.mapAsync;
  GPUBuffer.prototype.mapAsync = () => new Promise<void>((resolve) => (finish = resolve));
  class GPUDevice {
    submitted: unknown[][] = [];
    queue = { submit: (jobs: unknown[]) => void this.submitted.push(jobs) };
    createBuffer(): GPUBuffer {
      const buffer = new GPUBuffer();
      delete (buffer as Partial<GPUBuffer>).mapAsync;
      return buffer;
    }
  }
  Object.assign(globalThis, { GPUBuffer, GPUDevice });
  keepFirefoxLooking();

  const [device, other] = [new GPUDevice(), new GPUDevice()];
  other.createBuffer();
  const waiting = device.createBuffer().mapAsync();
  await sleep(60);
  assert.ok(device.submitted.length >= 4, `looked ${device.submitted.length} times`);
  assert.ok(device.submitted.every((jobs) => jobs.length === 0));
  finish();
  await waiting;
  const looks = device.submitted.length;
  await sleep(30);
  assert.equal(device.submitted.length, looks, 'no longer than necessary');
  assert.equal(other.submitted.length, 0);
});
