// Everything that was said in a room while this page was there, as a text that people can keep.

import type { Language, Pair } from '../shared/languages.ts';
import type { Caption } from '../shared/protocol.ts';
import { hasSpaces } from './speech/tinyasr/terms.ts';

/** For the dates. Usually those of the reader. */
interface Region {
  locale?: string;
  timeZone?: string;
}

export class Conversation {
  /** In the order in which people began to say them. */
  #captions = new Map<string, Caption>();

  get #finished(): Caption[] {
    return [...this.#captions.values()].filter(({ final }) => final);
  }

  get isEmpty(): boolean {
    return !this.#finished.length;
  }

  /** The last finished ones. */
  latest(most: number): Caption[] {
    return this.#finished.slice(-most);
  }

  /** The newest version of a caption. */
  find(speaker: string, id: string): Caption | undefined {
    return this.#captions.get(`${speaker}/${id}`);
  }

  /** The last finished ones that somebody began to say before this one. */
  before(speaker: string, id: string, most: number): Caption[] {
    const all = [...this.#captions.keys()];
    const at = all.indexOf(`${speaker}/${id}`);
    const earlier = new Set(at < 0 ? all : all.slice(0, at));
    return this.#finished.filter((caption) => earlier.has(`${caption.speaker}/${caption.id}`)).slice(-most);
  }

  /** Adds a caption, or a newer version of it. */
  add(caption: Caption): void {
    const key = `${caption.speaker}/${caption.id}`;
    const old = this.#captions.get(key);
    if (old?.final && !caption.final) return; // after an outage, the server can know less than this page
    if (!caption.text) this.#captions.delete(key); // it was nothing after all
    else this.#captions.set(key, old?.text === caption.text ? { ...caption, translation: caption.translation ?? old.translation } : caption);
  }

  /** Who said what, and when, each time followed by the translation. */
  asText(pair: Pair, { locale, timeZone }: Region = {}): string {
    const said = this.#finished;
    const clock = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone });
    const heading = [
      'Conversation with Tabtitles',
      whenOf(said, { locale, timeZone }),
      [...new Set(said.map(({ name }) => name))].join(', '),
      'Written and translated automatically, so it contains mistakes.',
    ];
    const paragraphs = inParagraphs(said).map((parts) => {
      const [{ name, lang, at }] = parts as [Caption];
      const other = pair.find((language) => language !== lang)!;
      const translated = parts.some(({ translation }) => translation);
      return [
        at === undefined ? name : `${name}, ${clock.format(at)}`,
        join(parts.map(({ text }) => text), lang),
        translated && join(parts.map(({ text, translation }) => translation ?? text), other),
      ];
    });
    return [heading, ...paragraphs].map((lines) => lines.filter(Boolean).join('\n')).join('\n\n') + '\n';
  }

  asFile(pair: Pair): File {
    const begin = this.#finished.find(({ at }) => at !== undefined)?.at ?? Date.now();
    // Such as 2027-01-02 14.03, in the order that sorts well, and without signs that a file cannot have in its name.
    const date = new Intl.DateTimeFormat('sv', { dateStyle: 'short', timeStyle: 'short' }).format(begin).replace(':', '.');
    return new File([this.asText(pair)], `Tabtitles ${date}.txt`, { type: 'text/plain' });
  }
}

function whenOf(said: readonly Caption[], { locale, timeZone }: Region): string {
  const times = said.flatMap(({ at }) => at ?? []);
  if (!times.length) return '';
  return new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short', timeZone }).formatRange(Math.min(...times), Math.max(...times));
}

/** What somebody says within a minute belongs together, as on the page. */
function inParagraphs(said: readonly Caption[]): Caption[][] {
  const paragraphs: Caption[][] = [];
  const minuteOf = ({ at = 0 }: Caption) => Math.floor(at / 60_000);
  for (const caption of said) {
    const last = paragraphs.at(-1);
    const before = last?.at(-1);
    const isSamePerson = before?.speaker === caption.speaker && before.voice === caption.voice;
    const goesOn = isSamePerson && before.lang === caption.lang && minuteOf(before) === minuteOf(caption);
    if (goesOn) last!.push(caption);
    else paragraphs.push([caption]);
  }
  return paragraphs;
}

const join = (texts: string[], language: Language | string) => texts.join(hasSpaces(language) ? ' ' : '');
