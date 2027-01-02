// Lets people hear what the speech model was given, so that they can tell a bad microphone from a bad model.

import { SAMPLE_RATE } from './speech/segmenter.ts';

/** As a WAV file, because an iPhone in silent mode does not play anything else. */
export function asFile(samples: Float32Array): Blob {
  const bytes = 2 * samples.length;
  const header = Uint32Array.of(
    ...[0x46464952, 36 + bytes, 0x45564157], // "RIFF", the size of what follows, "WAVE"
    ...[0x20746d66, 16, 0x10001, SAMPLE_RATE, 2 * SAMPLE_RATE, 0x100002], // "fmt ": one channel with 16 bits
    ...[0x61746164, bytes], // "data"
  );
  const data = Int16Array.from(samples, (sample) => 32767 * Math.max(-1, Math.min(1, sample)));
  return new Blob([header, data], { type: 'audio/wav' });
}

/** Back from such a file to what the speech model gets. */
export const samplesOf = async (file: Blob): Promise<Float32Array> =>
  Float32Array.from(new Int16Array(await file.slice(44).arrayBuffer()), (sample) => sample / 32767);

/** Plays one sound at a time. */
export class Player {
  #playing: { file: Blob; end: () => void } | undefined;
  #onchange: (playing: boolean) => void;

  constructor(onchange: (playing: boolean) => void) {
    this.#onchange = onchange;
  }

  /**
   * Resolves at the end. If this file is playing already, it only stops. Call from a click: browsers only allow sound to
   * start that way.
   */
  async play(file: Blob): Promise<void> {
    const again = this.#playing?.file === file;
    this.stop();
    if (again) return;
    const audio = new Audio(URL.createObjectURL(file));
    await new Promise<void>((end) => {
      this.#playing = { file, end };
      this.#onchange(true);
      audio.onpause = audio.onended = audio.onerror = () => end();
      setTimeout(end, (1000 * file.size) / (2 * SAMPLE_RATE) + 2000); // whatever happens, or the page would stay deaf
      audio.play().catch(() => end());
    }).finally(() => {
      audio.pause();
      URL.revokeObjectURL(audio.src);
    });
    if (this.#playing?.file !== file) return; // another one has started
    this.#playing = undefined;
    this.#onchange(false);
  }

  stop(): void {
    this.#playing?.end();
  }
}
