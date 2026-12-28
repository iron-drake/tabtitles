// Runs on the browser's audio thread: cuts the microphone signal into frames for the voice detector.

import { FRAME } from './segmenter.ts';

// AudioWorkletGlobalScope is not part of TypeScript's DOM types.
declare const registerProcessor: (name: string, processor: new () => AudioWorkletProcessor) => void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

class Capture extends AudioWorkletProcessor {
  #frame = new Float32Array(FRAME);
  #filled = 0;

  process([input]: Float32Array[][]): boolean {
    // The node is created with one channel, so stereo is already mixed down. It can be missing altogether.
    for (const sample of input?.[0] ?? []) {
      this.#frame[this.#filled++] = sample;
      if (this.#filled < FRAME) continue;
      this.port.postMessage(this.#frame, [this.#frame.buffer]);
      this.#frame = new Float32Array(FRAME);
      this.#filled = 0;
    }
    return true;
  }
}

registerProcessor('capture', Capture);
