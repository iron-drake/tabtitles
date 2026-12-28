// The parts of the engine's interface that the app uses.
// Source: https://github.com/mozilla/translations, version 0.6.0, as shipped with Firefox.

export interface List<T> {
  push_back(item: T): void;
  get(index: number): T;
  delete(): void;
}
export interface Memory {
  getByteArrayView(): Uint8Array;
}
export interface Bergamot {
  AlignedMemory: new (size: number, alignment: number) => Memory;
  AlignedMemoryList: new () => List<Memory>;
  TranslationModel: new (
    from: string,
    to: string,
    config: string,
    model: Memory,
    shortlist: Memory,
    vocabularies: List<Memory>,
    qualityModel: null,
  ) => object;
  BlockingService: new (config: { cacheSize: number }) => {
    translate(model: object, texts: List<string>, options: List<object>): List<{ getTranslatedText(): string }>;
  };
  VectorString: new () => List<string>;
  VectorResponseOptions: new () => List<object>;
}

export function loadBergamot(module: {
  wasmBinary: ArrayBuffer;
  INITIAL_MEMORY: number;
  print(line: string): void;
  onAbort(reason: unknown): void;
  onRuntimeInitialized(): void;
}): Bergamot;
