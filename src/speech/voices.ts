// Tells apart the people who share a microphone. A small model turns a piece of speech into a direction in a space with many
// dimensions (voices.worker.ts), and those of the same person are close together. Every new piece can change what was
// thought of the earlier ones, so all of them are sorted again each time.

/** One piece of speech, or several that belong together. */
interface Group {
  sum: Float32Array;
  /** The length of the sum. */
  size: number;
  seconds: number;
  pieces: number[];
}

/** The more somebody has said, the less noise there is in their direction: after this many seconds, half of it is signal. */
const NOISE = 1.15;
/** Two long recordings of the same person are about so alike. */
const TOP = 0.97;
/**
 * From here on, it is the same person. In tests with four people at a table, and with others who changed between Japanese and
 * English, everything from 0.6 to 0.75 gave nearly the same result.
 */
const SAME = 0.65;
/** Shorter pieces do not say enough about a voice to begin a new one. */
const CLEAR_SECONDS = 1.5;
/** Somebody has to say so much, in more than one piece, before they count. Anything can sound strange once. */
const CERTAIN = { seconds: 4, pieces: 2 };
/** Nobody can follow more people than this at one microphone. */
const MOST = 6;
/** Comparing more than this with each other would take too long. Then some old ones are put together for good. */
const MOST_GROUPS = 150;

export class Voices {
  #clear: Group[] = [];
  /** All of them, by their number, and who it was. */
  #pieces: { group: Group; who: number }[] = [];

  /** Adds a piece and returns its number. `voice` has the length 1. */
  add(voice: Float32Array, seconds: number): number {
    const piece = this.#pieces.length;
    const group = { sum: voice.map((value) => value * seconds), size: seconds, seconds, pieces: [piece] };
    this.#pieces.push({ group, who: this.who(piece - 1) });
    if (seconds >= CLEAR_SECONDS) this.#clear.push(group);
    this.#sort();
    return piece;
  }

  /** Who has said a piece: 0 is the first person. It can change with every new one. */
  who(piece: number): number {
    return this.#pieces[piece]?.who ?? 0;
  }

  /** By how much it is more like that person than like anybody else. */
  lead(piece: number): number {
    const { group, who } = this.#pieces[piece]!;
    const [own, others] = [true, false].map((isOwn) =>
      this.#people().filter((person) => (person.who === who) === isOwn).map((person) => alike(group, person.group)),
    );
    return Math.max(...own!) - Math.max(...others!);
  }

  /** Who it probably is, without remembering it. */
  guess(voice: Float32Array, seconds: number): number {
    const people = this.#people();
    const heard = { sum: voice, size: 1, seconds, pieces: [] };
    return people.length ? this.#nearest(heard, people).who : this.who(this.#pieces.length - 1);
  }

  #numbers = new Map<Group, number>();
  /** Who has certainly said a piece. For the others, it is only the nearest voice. */
  #owners = new Map<number, number>();
  #people = () => [...this.#numbers].map(([group, who]) => ({ group, who }));
  #nearest = (heard: Group, people: { group: Group; who: number }[]) =>
    people.reduce((best, person) => (alike(heard, person.group) > alike(heard, best.group) ? person : best));

  #sort(): void {
    const groups = sorted(this.#clear);
    const people = groups
      .filter(({ seconds, pieces }) => seconds >= CERTAIN.seconds && pieces.length >= CERTAIN.pieces)
      .toSorted((a, b) => b.seconds - a.seconds)
      .slice(0, MOST);
    if (!people.length) return;
    this.#number(people);
    const all = this.#people();
    for (const [i, piece] of this.#pieces.entries()) piece.who = this.#owners.get(i) ?? this.#nearest(piece.group, all).who;
    while (this.#clear.length > MOST_GROUPS) this.#join(groups);
  }

  /** Everybody keeps the number that most of their pieces had, and new people get the next one, in the order in which they came. */
  #number(people: Group[]): void {
    const taken = new Set<number>();
    this.#numbers = new Map();
    for (const group of people) {
      const votes = new Map<number, number>();
      for (const piece of group.pieces) {
        const who = this.#owners.get(piece);
        if (who !== undefined) votes.set(who, (votes.get(who) ?? 0) + this.#pieces[piece]!.group.seconds);
      }
      const old = [...votes].toSorted((a, b) => b[1] - a[1]).find(([who]) => !taken.has(who));
      if (!old) continue;
      taken.add(old[0]);
      this.#numbers.set(group, old[0]);
    }
    const first = ({ pieces }: Group) => Math.min(...pieces);
    for (const group of people.filter((group) => !this.#numbers.has(group)).toSorted((a, b) => first(a) - first(b))) {
      let who = 0;
      while (taken.has(who)) who++;
      taken.add(who);
      this.#numbers.set(group, who);
    }
    this.#owners = new Map([...this.#numbers].flatMap(([group, who]) => group.pieces.map((piece) => [piece, who] as const)));
  }

  /** The two oldest of the person who has said the most. */
  #join(groups: Group[]): void {
    const most = groups.reduce((a, b) => (b.pieces.length > a.pieces.length ? b : a));
    const [one, other] = this.#clear.filter(({ pieces }) => most.pieces.includes(pieces[0]!));
    this.#clear = [together(one!, other!), ...this.#clear.filter((group) => group !== one && group !== other)];
  }
}

const trust = (seconds: number) => Math.sqrt(seconds / (seconds + NOISE));
/** Ten times as fast as with `reduce`, and it runs ten thousand times for every piece. */
function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}
/** About 1 for the same person, however short it is. */
const alike = (a: Group, b: Group) => dot(a.sum, b.sum) / (a.size * b.size) / (TOP * trust(a.seconds) * trust(b.seconds));

function together(a: Group, b: Group): Group {
  const sum = a.sum.map((value, i) => value + b.sum[i]!);
  return { sum, size: Math.sqrt(dot(sum, sum)), seconds: a.seconds + b.seconds, pieces: [...a.pieces, ...b.pieces] };
}

/** Puts the two that are most alike together, again and again, until nothing is alike any more. */
function sorted(all: readonly Group[]): Group[] {
  const groups: (Group | undefined)[] = [...all];
  const near = groups.map((a, i) => groups.map((b, k) => (k < i ? alike(a!, b!) : -1)));
  for (;;) {
    let [best, x, y] = [SAME, -1, -1];
    for (let i = 1; i < groups.length; i++) {
      if (!groups[i]) continue;
      for (let k = 0; k < i; k++) if (groups[k] && near[i]![k]! > best) [best, x, y] = [near[i]![k]!, i, k];
    }
    if (x < 0) return groups.filter((group) => !!group);
    groups[y] = together(groups[y]!, groups[x]!);
    groups[x] = undefined;
    for (const [i, group] of groups.entries()) {
      if (group && i !== y) near[Math.max(i, y)]![Math.min(i, y)] = alike(group, groups[y]!);
    }
  }
}
