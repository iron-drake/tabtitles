// Puts names and terms into a text where a speech model has probably misheard them. The model itself decides that: it
// tells how likely it finds the text with a term, given the sound, compared with what it has written.

import { insert, mostWords, unlike, wordsOf, type Word } from './sounds.ts';
import { hasSpaces, type Term } from './tinyasr/terms.ts';

export interface Reader {
  /** The tokens that a text consists of. It is asked about the same terms again and again. */
  tokens(text: string): readonly number[];
  /** The token that ends a text. */
  end: number;
  /** Lets the model read some tokens. Then it knows how likely each token would be at a position, as a log-probability. */
  read(tokens: readonly number[]): Promise<Opinion>;
}
export type Opinion = (position: number) => Float32Array;

/** A term that could have been meant from a word on, and the most that could speak for it. */
interface Guess {
  term: string;
  from: number;
  hope: number;
}

/** So many tokens after a term still say something about it. */
const AHEAD = 6;

/**
 * Rare names look unlikely to a model even if somebody says them. So a text with one may be less likely by so much, as a
 * logarithm. The first number is for terms of a single token, such as "Will", which are words that the model knows well.
 */
const CREDIT = [8, 15, 18, 20];
/** The less the replaced words sound like the term, the less, for each of its letters. */
const DOUBT = 30;
/** Chinese characters do not show how they sound. So for names such as 香織, only the model can say whether they fit. */
const CREDIT_FOR_CHARACTERS = 5;
/** Whether it is "will" or "Will" is something that models know. */
const CREDIT_FOR_CAPITALS = 2;

/** Models have hardly ever seen names with unusual capitals, so they are also asked about "Sonae" for "SONAE". */
const forModel = (term: string) => [
  ...new Set([term, term.replace(/\p{L}+/gu, (word) => (/\p{Lu}{4}|\p{L}\p{Lu}+\p{Ll}|\p{Ll}\p{Lu}/u.test(word) ? word[0] + word.slice(1).toLowerCase() : word))]),
];

/** `most`: how many guesses to look at. Each takes the model about as long as one to three words. */
export async function lookAgain(text: string, terms: readonly Term[], language: string, reader: Reader, most = 10): Promise<string> {
  if (!text || !terms.length || !most) return text;
  let page = await Page.of(text, terms, language, reader);
  const guesses = guessesFor(page, terms, reader).slice(0, most).sort((a, b) => a.from - b.from);
  // From left to right, because a name that the model has just read is no longer a surprise to it.
  for (let shift = 0, i = 0; i < guesses.length; ) {
    const { from } = guesses[i]!;
    let best: Found | undefined;
    // Several can compete for the same words.
    for (; guesses[i] && (guesses[i]!.from === from || guesses[i]!.from + shift < (best?.to ?? 0)); i++) {
      best = (await page.compare(guesses[i]!.term, guesses[i]!.from + shift, best?.value)) ?? best;
    }
    if (!best) continue;
    shift += best.text.length - page.text.length;
    page = await Page.of(best.text, terms, language, reader);
  }
  return page.text;
}

function guessesFor(page: Page, terms: readonly Term[], reader: Reader): Guess[] {
  const guesses: Guess[] = [];
  const comma = reader.tokens('、').length;
  for (const { written } of terms) {
    // A word begins with another token if there is no space before it.
    const beginnings = forModel(written).map((form) => reader.tokens(form)[0]!);
    const inside = hasSpaces(page.language) ? beginnings : forModel(written).map((form) => reader.tokens(`、${form}`)[comma]!);
    for (const [i, { from, to }] of page.words.entries()) {
      // The rest of "it's", but not of "l'Oréal".
      if (to - from <= 2 && /['’]/.test(page.text[from - 1] ?? '')) continue;
      const hope = page.hopeFor(written, i, from === 0 ? beginnings : inside);
      if (hope > 0) guesses.push({ term: written, from, hope });
    }
  }
  return guesses.sort((a, b) => b.hope - a.hope);
}

/** So many words that a term could replace, up to some position. */
interface Option {
  words: number;
  to: number;
  credit: number;
  old: number;
}

/** A term that is worth it, by how much, and the text with it. `to`: up to where it replaces the old one. */
interface Found {
  value: number;
  text: string;
  to: number;
}

/** A text, and what the model thinks of it. */
class Page {
  readonly text: string;
  readonly language: string;
  readonly words: Word[];
  #reader: Reader;
  #tokens: readonly number[];
  #opinion: Opinion;
  /** The position of the first token of each word, if it begins with one. */
  #starts: (number | undefined)[];
  /** From where on the text is certainly the same if everything before a word changes. */
  #nexts: number[];
  /** How likely everything from a position on is, up to the end. */
  #rest: Float64Array;
  /** Where terms from the list are already, and what speaks for them. */
  #known: { term: string; from: number; to: number; credit: number }[];

  static async of(text: string, terms: readonly Term[], language: string, reader: Reader): Promise<Page> {
    const tokens = reader.tokens(text);
    return new Page(text, terms, language, reader, tokens, await reader.read(tokens));
  }

  private constructor(text: string, terms: readonly Term[], language: string, reader: Reader, tokens: readonly number[], opinion: Opinion) {
    this.text = text;
    this.language = language;
    this.words = wordsOf(text, language);
    this.#reader = reader;
    this.#tokens = tokens;
    this.#opinion = opinion;
    this.#starts = this.words.map(({ from }) => {
      const before = this.#begin(from, '');
      return before && before.length;
    });
    this.#nexts = [...this.#starts, tokens.length].map((start) => start ?? -1);
    for (let i = this.#nexts.length - 2; i >= 0; i--) if (this.#nexts[i] === -1) this.#nexts[i] = this.#nexts[i + 1]!;
    this.#rest = new Float64Array(tokens.length + 2);
    for (let i = tokens.length; i >= 0; i--) this.#rest[i] = this.#rest[i + 1]! + opinion(i)[tokens[i] ?? reader.end]!;
    this.#known = terms.flatMap(({ written: term }) =>
      placesOf(term, text, language).map((from) => ({ term, from, to: from + term.length, credit: this.#creditFor(term) })),
    );
  }

  /** For a term that sounds exactly like what was heard. It depends on its number of tokens, in the middle of a text. */
  #creditFor(term: string): number {
    const length = hasSpaces(this.language)
      ? this.#reader.tokens(term).length
      : this.#reader.tokens(`、${term}`).length - this.#reader.tokens('、').length;
    return CREDIT[Math.min(CREDIT.length, length) - 1]!;
  }

  /** How likely the text is from a token on, up to where only so many tokens are left, and a bit further. */
  #oldLikely(at: number, left: number): number {
    return this.#rest[at]! - this.#rest[this.#tokens.length - left + Math.min(AHEAD, left + 1)]!;
  }

  /**
   * What a term could replace from a word on, how much speaks for it apart from the model's opinion, and at least how
   * likely the old words were. If the term cannot be more likely than `likely`, those without a chance are missing.
   */
  #options(term: string, word: number, at: number, likely = 0): Option[] {
    const most = this.#creditFor(term);
    const last = Math.min(this.words.length, word + mostWords(term, this.language));
    const oldUpTo = (word: number) => this.#oldLikely(at, this.#tokens.length - this.#nexts[word]!);
    if (likely + most <= oldUpTo(last)) return []; // which is how nearly all of them end
    const { from } = this.words[word]!;
    // It is there already, from here on or around here.
    if (this.#known.some((known) => known.term === term && known.from <= from && known.to > from)) return [];
    const options: Option[] = [];
    for (let end = word; end <= last; end++) {
      const old = oldUpTo(end);
      if (likely + most <= old) continue;
      const to = end === word ? from : this.words[end - 1]!.to; // before the word, or instead of some
      const near = this.#known.filter((known) => known.from < to && known.to > from);
      if (near.some((known) => known.term === term)) break;
      const heard = this.text.slice(from, to);
      const onlyCapitals = heard.toLowerCase() === term.toLowerCase() && !/.\p{Lu}/u.test(term.replace(/\P{L}+\p{Lu}/gu, ''));
      const bySound = most - DOUBT * unlike(term, heard, (likely + most - old) / DOUBT);
      const credit =
        onlyCapitals ? CREDIT_FOR_CAPITALS
        : heard && /\p{Script=Han}/u.test(term) ? Math.max(CREDIT_FOR_CHARACTERS, bySound)
        : bySound;
      // If the list has both "Bernd" and "Berndt", it speaks for both of them.
      const lost = near.filter((known) => !isIn(known.term, term, this.language));
      options.push({ words: end - word, to, credit: credit - Math.max(0, ...lost.map((known) => known.credit)), old });
    }
    return options;
  }

  /** The most that could speak for a term from a word on, if everything after its first token were certain. */
  hopeFor(term: string, word: number, beginnings: number[]): number {
    const at = this.#starts[word];
    if (at === undefined) return -Infinity;
    const scores = this.#opinion(at);
    const first = Math.max(...beginnings.map((token) => scores[token]!));
    return Math.max(...this.#options(term, word, at, first).map(({ credit, old }) => first + credit - old));
  }

  /** The tokens of the text up to somewhere, and something else after it, if they are the same as in the whole text. */
  #begin(from: number, more: string): readonly number[] | undefined {
    const before = this.text.slice(0, from);
    const tokens = more ? this.#reader.tokens(before + more) : before.trim() ? this.#reader.tokens(before.trimEnd()) : [];
    const length = more ? this.#begin(from, '')?.length : tokens.length;
    if (length === undefined) return undefined;
    for (let i = 0; i < length; i++) if (tokens[i] !== this.#tokens[i]) return undefined;
    return tokens;
  }

  /** Whether more speaks for a term from here on than so much. */
  async compare(term: string, from: number, value = 0): Promise<Found | undefined> {
    const word = this.words.findIndex((each) => each.from === from);
    const at = this.#starts[word];
    if (at === undefined) return undefined;
    let best: Found | undefined;
    const isBetter = (other: number) => other > (best?.value ?? value);
    const options = this.#options(term, word, at);
    for (const form of forModel(term)) {
      const begun = this.#begin(from, form);
      if (!begun) continue;
      const opinion = await this.#reader.read(begun);
      let likely = 0;
      for (let i = at; i < begun.length; i++) likely += opinion(i)[begun[i]!]!;
      if (!options.some(({ credit, old }) => isBetter(likely + credit - old))) continue;
      // The old words that go on best after the term say how many of them it replaces.
      const after = opinion(begun.length);
      const complete = options
        .map((option) => {
          const gap = option.words === 0 && hasSpaces(this.language) ? ' ' : '';
          const tokens = this.#reader.tokens(this.text.slice(0, from) + form + gap + this.text.slice(option.to));
          // From there on, both texts are the same.
          let left = 0;
          while (left < tokens.length - begun.length && left < this.#tokens.length - at && tokens.at(-1 - left) === this.#tokens.at(-1 - left)) left++;
          const old = this.#oldLikely(at, left);
          return { ...option, gap, tokens, left, old, hope: likely + after[tokens[begun.length] ?? this.#reader.end]! + option.credit - old };
        })
        .filter(({ tokens }) => begun.every((token, i) => token === tokens[i]))
        .sort((a, b) => b.hope - a.hope);
      for (const { to, gap, tokens, left, hope, credit, old } of complete.slice(0, 2)) {
        if (!isBetter(hope)) break;
        const until = tokens.length - left + Math.min(AHEAD, left + 1);
        const opinion = await this.#reader.read(tokens.slice(0, until));
        let sum = likely;
        for (let i = begun.length; i < until; i++) sum += opinion(i)[tokens[i] ?? this.#reader.end]!;
        const result = sum + credit - old;
        if (!isBetter(result)) continue;
        const [before, rest] = [this.text.slice(0, from), this.text.slice(to)];
        best = { value: result, to, text: hasSpaces(this.language) ? before + term + gap + rest : insert(before, term, rest) };
      }
    }
    return best;
  }
}

/** Where a term is already, as a word of its own. */
function placesOf(term: string, text: string, language: string): number[] {
  const places: number[] = [];
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
    if (!hasSpaces(language) || !/[\p{L}\p{N}]/u.test((text[at - 1] ?? '') + (text[at + term.length] ?? ''))) places.push(at);
  }
  return places;
}
const isIn = (term: string, text: string, language: string) => placesOf(term, text, language).length > 0;
