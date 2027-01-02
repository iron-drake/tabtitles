// The voice detector, which works in the background. Everything that the page listens to has its own line to it.

import type { SegmentEvent } from './segmenter.ts';
import type { DetectorNews } from './vad.worker.ts';

/** If nothing has been heard of it for this long, it does not come any more. */
const PATIENCE_MS = 60_000;

export interface Line {
  /** An utterance begins, grows, pauses or ends. */
  heard(event: SegmentEvent): void;
  /** It does not work, or not any more. */
  broken(problem: string): void;
  /** At the end of the audio. */
  signal: AbortSignal;
}

export class Detector {
  #running: { worker: Worker; ready: Promise<void> } | null = null;
  #lines = new Set<Line>();

  /** Frames of audio and news of finished sentences go into the port. `ready` may never resolve. */
  open(line: Line): { port: MessagePort; ready: Promise<void> } {
    this.#running ??= this.#load();
    const { worker, ready } = this.#running;
    const { port1: port, port2 } = new MessageChannel();
    port.onmessage = ({ data }: MessageEvent<SegmentEvent>) => line.heard(data);
    worker.postMessage(port2, [port2]);
    this.#lines.add(line);
    line.signal.addEventListener('abort', () => {
      this.#lines.delete(line);
      port.postMessage(null);
    });
    return { port, ready };
  }

  #load(): { worker: Worker; ready: Promise<void> } {
    const worker = new Worker(new URL('./vad.worker.ts', import.meta.url), { type: 'module', name: 'voice-detector' });
    const broken = (reason: string) => {
      clearTimeout(timer);
      worker.terminate();
      if (this.#running?.worker !== worker) return;
      this.#running = null; // so that the next attempt starts with a new one
      for (const line of [...this.#lines]) line.broken(`The voice detector does not work: ${reason}`);
    };
    const patience = () => setTimeout(() => broken('it could not be loaded. Is your internet connection slow?'), PATIENCE_MS);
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
}
