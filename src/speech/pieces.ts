// Downloads the large files of Cohere's model, and lets the browser keep them in pieces. In Safari's engine, the usual way
// takes up to four times the size of a file in memory, and an iPhone closes a page that takes too much. This way takes at
// most 1.6 times. If the page is closed or crashes half-way, the download goes on from there the next time.

import { Unreachable, discard, steadyFetch } from '../steady-fetch.ts';

/** One that never changes. */
export interface LargeFile {
  url: string;
  bytes: number;
}

/** How much has arrived so far, or that the connection broke off. */
export type Progress = (loaded: number, total: number, trouble: boolean) => void;

type Part = Uint8Array<ArrayBuffer>;

const PIECE = 8 * 2 ** 20;
const keyOf = ({ url }: LargeFile, from: number) => `${url}?from=${from}`;

export class LargeFiles {
  /** Missing in some private windows. */
  #cache: Cache | undefined;
  #onProgress: Progress;
  #pause: number | undefined;
  /** So many bytes of each file have arrived. */
  #loaded = new Map<LargeFile, number>();

  constructor(cache: Cache | undefined, onProgress: Progress, pause?: number) {
    this.#cache = cache;
    this.#onProgress = onProgress;
    this.#pause = pause;
  }

  /** Downloads the first of these versions of a model that can be had, and returns its place in the list. */
  async keepFirst(versions: LargeFile[][]): Promise<number> {
    for (const [i, files] of versions.entries()) {
      try {
        await this.#keepAll(files);
        await this.#forgetAllBut(files);
        return i;
      } catch (error) {
        const others = versions.slice(i + 1);
        // Without a good connection, a larger one cannot be downloaded either, but it may already be here.
        if (!others.length || (error instanceof Unreachable && !(await this.#hasOneOf(others)))) throw error;
        console.warn('This version of the speech model cannot be downloaded, so another one is used.', error);
      }
    }
    throw new Error('there is no version of it.');
  }

  /**
   * One of these files, as an answer from the web. What the browser had no space for is downloaded now. Its reader has to
   * copy each part before it asks for the next one, because then the memory of the part is given back.
   */
  open(file: LargeFile): Response {
    let from = 0;
    let last: Part | undefined;
    let download: ReadableStreamDefaultReader<Part> | undefined;
    const next = async (): Promise<Part | undefined> => {
      if (from >= file.bytes) return undefined;
      const kept = download ? undefined : await this.#cache?.match(keyOf(file, from));
      if (kept) return new Uint8Array(await kept.arrayBuffer());
      download ??= await this.#download(file, from);
      return (await download.read()).value;
    };
    const parts: UnderlyingDefaultSource<Part> = {
      pull: async (controller) => {
        if (last) discard(last);
        last = await next();
        if (!last) return controller.close();
        from += last.length;
        this.#arrived(file, from);
        controller.enqueue(last);
      },
      cancel: () => download?.cancel(),
    };
    const body = new ReadableStream(parts, { highWaterMark: 0 }); // only one part at a time
    return new Response(body, { headers: { 'Content-Length': String(file.bytes) } });
  }

  async #keepAll(files: LargeFile[]): Promise<void> {
    this.#loaded = new Map(files.map((file) => [file, 0]));
    const kept = await this.#keys();
    const downloads: { file: LargeFile; from: number; parts: ReadableStreamDefaultReader<Part> }[] = [];
    try {
      for (const file of files) {
        const from = countKept(file, kept);
        this.#arrived(file, from);
        if (from < file.bytes) downloads.push({ file, from, parts: await this.#download(file, from) });
      }
    } catch (error) {
      for (const { parts } of downloads) void parts.cancel();
      throw error;
    }
    await Promise.all(downloads.map(({ file, from, parts }) => this.#keep(file, from, parts)));
  }

  async #keep(file: LargeFile, from: number, parts: ReadableStreamDefaultReader<Part>): Promise<void> {
    if (!this.#cache) return parts.cancel(); // the file is there, and `open` downloads it
    const piece = new Uint8Array(Math.min(PIECE, file.bytes - from));
    let size = 0;
    for (;;) {
      const { value } = await parts.read();
      if (!value) return;
      for (let at = 0; at < value.length; ) {
        const part = value.subarray(at, at + piece.length - size);
        piece.set(part, size);
        at += part.length;
        size += part.length;
        if (size < piece.length && from + size < file.bytes) continue;
        try {
          await this.#cache.put(keyOf(file, from), new Response(piece.subarray(0, size)));
        } catch (error) {
          console.warn('The browser has no space to keep the speech model.', error);
          this.#loaded.set(file, from);
          return parts.cancel();
        }
        from += size;
        size = 0;
      }
      this.#arrived(file, from + size);
    }
  }

  async #download({ url, bytes }: LargeFile, from: number): Promise<ReadableStreamDefaultReader<Part>> {
    const sign = (trouble: boolean) => trouble && this.#report(true);
    const response = await steadyFetch(url, {}, sign, this.#pause, from, bytes);
    if (!response.ok || !response.body) throw new Error(`HTTP status ${response.status} for ${url}`);
    return response.body.getReader();
  }

  /** Whether all files of at least one of these versions are here. */
  async #hasOneOf(versions: LargeFile[][]): Promise<boolean> {
    const kept = await this.#keys();
    return versions.some((files) => files.every((file) => countKept(file, kept) === file.bytes));
  }

  /** Not `match`, because Safari then reads the contents as well. */
  async #keys(): Promise<Set<string>> {
    return new Set((await this.#cache?.keys())?.map(({ url }) => url));
  }

  async #forgetAllBut(files: LargeFile[]): Promise<void> {
    for (const key of await this.#keys()) {
      if (!files.some(({ url }) => key.startsWith(`${url}?`))) await this.#cache?.delete(key);
    }
  }

  #arrived(file: LargeFile, bytes: number): void {
    this.#loaded.set(file, Math.max(bytes, this.#loaded.get(file) ?? 0));
    this.#report(false);
  }

  #report(trouble: boolean): void {
    let loaded = 0;
    let total = 0;
    for (const [{ bytes }, arrived] of this.#loaded) {
      loaded += arrived;
      total += bytes;
    }
    this.#onProgress(loaded, total, trouble);
  }
}

/** So many bytes are here, without a gap. */
function countKept(file: LargeFile, keys: Set<string>): number {
  let from = 0;
  while (from < file.bytes && keys.has(keyOf(file, from))) from += PIECE;
  return Math.min(from, file.bytes);
}
