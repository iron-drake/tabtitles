// The languages that a room can have. TinyASR and the translator of Firefox know all of them.

export const LANGUAGES = [
  'en', 'ar', 'cs', 'da', 'de', 'el', 'es', 'fi', 'fr', 'hi', 'hu', 'id', 'it', 'ja',
  'ko', 'nl', 'no', 'pl', 'pt', 'ro', 'ru', 'sv', 'th', 'tr', 'uk', 'vi', 'zh',
] as const;

export type Language = (typeof LANGUAGES)[number];

/** The two languages of a room. Everyone can speak either, and reads both. */
export type Pair = readonly [Language, Language];

export const isLanguage = (value: unknown): value is Language => LANGUAGES.includes(value as Language);

export const isPair = (value: unknown): value is Pair =>
  Array.isArray(value) && value.length === 2 && value.every(isLanguage) && value[0] !== value[1];
