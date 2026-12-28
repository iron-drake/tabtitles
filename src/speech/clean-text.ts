// Tidies raw model output. Speech models have learned from subtitles as well, so they sometimes write
// sound effects, and they sometimes get stuck repeating themselves. Everything else is left alone: a
// filter that guesses which sentences are "wrong" would also delete things people really said.

const ANNOTATION = /\[[^\]]*\]|[♪♫♬]+/gu;
const ONLY_ANNOTATION = /^(?:\([^)]*\)|（[^）]*）|\*[^*]*\*|[\s\p{P}])+$/u;
/** The same few words five or more times in a row. */
const LOOP = /(.{1,60}?)\1{4,}/gsu;

export function cleanText(raw: string): string {
  const text = raw
    .replace(ANNOTATION, ' ')
    .replace(LOOP, (loop, unit: string) => (/\p{L}/u.test(unit) ? unit.repeat(3) : loop)) // keep 1000000
    .replace(/\s+/g, ' ')
    .trim();
  return ONLY_ANNOTATION.test(text) ? '' : text;
}

const words = (text: string, language: string) =>
  [...new Intl.Segmenter(language, { granularity: 'word' }).segment(text)].filter((part) => part.isWordLike);

export function withoutLastWord(text: string, language: string): string {
  return text.slice(0, words(text, language).at(-1)?.index ?? 0).trimEnd();
}

export const wordCount = (text: string, language: string) => words(text, language).length;

/** Whether the text reads like a complete sentence. Models end those with a full stop, even live. */
export function endsSentence(text: string, language: string): boolean {
  if (!text || ['ja', 'zh', 'th'].includes(language)) return true; // often written without one
  return /[.?!؟।]["'”“’»）)]*$/u.test(text) && !/(\.\.\.|…)$/.test(text);
}

/** Whether the text ends in the same few tokens over and over: at least four times, and at least twelve tokens. */
export function isLooping(tokens: bigint[]): boolean {
  for (let unit = 1; unit <= 12; unit++) {
    const start = tokens.length - unit * Math.max(4, Math.ceil(12 / unit));
    if (start < 4) continue; // the first tokens are a prompt
    let i = tokens.length - 1;
    while (i >= start + unit && tokens[i] === tokens[i - unit]) i--;
    if (i < start + unit) return true;
  }
  return false;
}
