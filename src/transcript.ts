// A scrolling list of captions in one language. The page has two of them, side by side.

import type { Language } from '../shared/languages.ts';
import type { Caption } from '../shared/protocol.ts';
import { languageName } from './languages.ts';
import type { Span } from './speech/changes.ts';

const MAX_SHOWN = 500;
/** A translation that takes longer than this will probably not come, so show the original. */
const PATIENCE_MS = 5000;
/** So many captions in each language keep their sound. It takes up a lot of memory. */
export const MAX_RECORDED = 50;

/** What people can do with a caption that this page has recorded. */
export interface Recorded {
  /** Resolves at the end. */
  play(): Promise<void>;
  /** Parts of the text that may be wrong. */
  doubts: readonly Span[];
  /** Because of one of these parts, or as a whole. */
  correct(doubt?: Span): void;
}

export class Transcript {
  #title: HTMLElement;
  #scroller: HTMLElement;
  #log: HTMLElement;
  #list: HTMLElement;
  #empty: HTMLElement;
  #latest: HTMLElement;
  /** Everything appears here in this language. */
  #language: Language = 'en';
  #items = new Map<string, HTMLLIElement>();
  /** Keep the newest caption in view. Ends when the reader scrolls back, until they return to the end. */
  #following = true;

  onfocus = () => {};

  constructor(pane: HTMLElement) {
    const find = (selector: string) => pane.querySelector<HTMLElement>(selector)!;
    this.#title = find('h2');
    this.#scroller = find('.transcript');
    this.#empty = find('.empty');
    this.#log = find('.log');
    this.#list = find('.captions');
    this.#latest = find('.latest');
    this.#latest.onclick = () => {
      this.#scrollToEnd();
      this.#scroller.focus(); // the button is gone now
    };
    this.#scroller.onscroll = () => {
      const { scrollHeight, scrollTop, clientHeight } = this.#scroller;
      this.#following = scrollHeight - scrollTop - clientHeight < 60;
      if (this.#following) this.#latest.hidden = true;
    };
    this.#scroller.onfocus = () => this.onfocus();
    this.#list.onkeydown = (event) => this.#moveBetweenButtons(event);
    // Turning the phone or resizing the window moves the end out of view. The small window needs an observer of its own,
    // because the page is in the background then.
    new pane.ownerDocument.defaultView!.ResizeObserver(() => {
      if (this.#following) this.#scrollToEnd();
    }).observe(this.#scroller);
  }

  /** Starts empty. */
  open(language: Language): void {
    this.#language = language;
    this.#title.textContent = languageName(language);
    this.#title.lang = language;
    this.#scroller.ariaLabel = `Captions, ${languageName(language)}`;
    this.#latest.ariaLabel = `Jump to latest, ${languageName(language)}`;
    this.#items.clear();
    this.#list.replaceChildren();
    this.#empty.hidden = false;
    this.#latest.hidden = true;
    this.#following = true;
    this.announce(false);
  }

  /** So that the arrow keys scroll it. */
  focus(): void {
    this.#scroller.focus({ focusVisible: false });
  }

  /** Whether a screen reader reads out new captions. */
  announce(on: boolean): void {
    this.#log.ariaLive = on ? 'polite' : 'off';
  }

  /**
   * Adds a caption, or updates the one with the same speaker and id. Empty text removes it.
   * For `old` ones there is no point in waiting for a translation.
   */
  show(caption: Caption, isOld = false, recorded?: Recorded): void {
    const key = `${caption.speaker}/${caption.id}`;
    const old = this.#items.get(key);
    if (caption.text) {
      const translated = caption.lang !== this.#language;
      if (translated && caption.translation) {
        caption = { ...caption, text: caption.translation, lang: this.#language };
      } else if (translated && !(isOld && caption.final)) {
        // Until it is translated, keep what there is, or show that somebody is speaking.
        if (!old) this.#put(key, { ...caption, text: '', final: false, lang: this.#language }, old);
        if (caption.final) {
          this.#items.get(key)?.classList.add('waiting');
          setTimeout(() => this.#stopWaiting(key, caption), PATIENCE_MS);
        }
        return;
      } else if (!translated && old && !caption.final && caption.translation) {
        return; // the same text as a moment ago, which does not make it more certain
      }
    }
    const focused = old?.querySelector('button:focus')?.className;
    this.#put(key, caption, old);
    const text = this.#items.get(key)?.querySelector('.text');
    if (!recorded || !caption.final || !text || text.querySelector('button')) return;
    const tools = document.createElement('span'); // which stay on the same line
    tools.className = 'tools';
    tools.append(playButton(recorded), correctButton(recorded));
    text.replaceChildren(...withDoubts(caption.text, recorded), tools);
    if (focused) text.querySelector<HTMLElement>(`.${focused}`)?.focus(); // it was corrected
    const all = [...this.#list.querySelectorAll('.text:has(button)')];
    if (all.length > MAX_RECORDED) {
      const oldest = all.shift()!;
      oldest.replaceChildren(textOf(oldest));
    }
    // Only the newest is reached with Tab, or dozens would be in front of the button that turns the microphone off.
    for (const each of all) for (const button of each.querySelectorAll('button')) button.tabIndex = each === all.at(-1) ? 0 : -1;
    if (this.#following) this.#scrollToEnd();
  }

  /** With the arrow keys. */
  #moveBetweenButtons(event: KeyboardEvent): void {
    const button = event.target as HTMLButtonElement;
    const buttons = [...this.#list.querySelectorAll<HTMLButtonElement>(`.${button.className}`)];
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    const next = step && buttons[buttons.indexOf(button) + step];
    if (!next) return;
    event.preventDefault(); // it would scroll as well
    next.focus();
  }

  /** Settles for the original. The translation of an earlier part would look as if that was all they said. */
  #stopWaiting(key: string, caption: Caption): void {
    const item = this.#items.get(key);
    if (item?.classList.contains('interim')) this.#put(key, caption, item);
  }

  #put(key: string, caption: Caption, old: HTMLLIElement | undefined): void {
    // After an outage the server repeats what it knows, which can be older than what is shown.
    const finished = old && !old.classList.contains('interim');
    if (finished && !caption.final) return;
    const isOther = old && !!caption.text && old.dataset.speaker !== personIn(caption);
    if (isOther) this.#rename(old, caption);
    if (finished && textOf(old.querySelector('.text')!) === caption.text) return;

    if (!caption.text && caption.final) {
      const next = old?.nextElementSibling;
      old?.remove();
      this.#items.delete(key);
      this.#markContinued(next);
    } else if (old && !caption.final) {
      showUnfinished(old.querySelector('.text')!, caption.text);
    } else {
      const item = render(caption, caption.lang !== this.#language);
      if (old) old.replaceWith(item); // a new element, so that screen readers announce finished text once
      else this.#list.append(item);
      this.#items.set(key, item);
      this.#markContinued(item);
      this.#markContinued(item.nextElementSibling);
    }
    for (const [oldest, item] of this.#items) {
      if (this.#items.size <= MAX_SHOWN) break;
      item.remove();
      this.#items.delete(oldest);
      this.#markContinued(this.#list.firstElementChild);
    }
    this.#empty.hidden = this.#items.size > 0;
    if (this.#following) this.#scrollToEnd();
    else if (!old && this.#items.has(key)) this.#latest.hidden = false;
  }

  /** It was somebody else at the same microphone. */
  #rename(item: HTMLLIElement, caption: Caption): void {
    markPerson(item, caption);
    item.querySelector('.name')!.textContent = caption.name;
    this.#markContinued(item);
    this.#markContinued(item.nextElementSibling);
  }

  /** Removes what was still being spoken, but not what only waits for its translation. */
  dropUnfinished(): void {
    for (const [key, item] of this.#items) {
      if (!item.classList.contains('interim') || item.classList.contains('waiting')) continue;
      const next = item.nextElementSibling;
      item.remove();
      this.#items.delete(key);
      this.#markContinued(next);
    }
  }

  /** The name and the time are only shown where someone starts talking, and again after a minute, not on every sentence. */
  #markContinued(item: Element | null | undefined): void {
    if (!(item instanceof HTMLElement)) return;
    const previous = item.previousElementSibling as HTMLElement | null;
    const isSameMinute = !!previous && minuteOf(previous) === minuteOf(item);
    item.classList.toggle('continued', isSameMinute && previous.dataset.speaker === item.dataset.speaker);
    const time = item.querySelector('time');
    if (time) time.ariaHidden = String(isSameMinute); // or screen readers would say it again and again
  }

  #scrollToEnd(): void {
    this.#scroller.scrollTop = this.#scroller.scrollHeight;
    this.#latest.hidden = true;
  }
}

/** Without what is on the buttons after it. */
const textOf = (element: Element) =>
  [...element.childNodes].map((node) => ((node as Element).className === 'tools' ? '' : node.textContent)).join('');

/** These are only for a mouse or a finger. Everybody else has the button. */
function withDoubts(text: string, { doubts, correct }: Recorded): (string | HTMLElement)[] {
  let end = 0;
  const parts = doubts.flatMap((doubt) => {
    const word = document.createElement('span');
    word.className = 'doubt';
    word.textContent = text.slice(doubt.from, doubt.to);
    word.title = 'The app is not sure of this. Click to correct it.';
    word.onclick = () => correct(doubt);
    const before = text.slice(end, doubt.from);
    end = doubt.to;
    return [before, word];
  });
  return [...parts, text.slice(end)];
}

function smallButton(name: string, title: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = name;
  button.lang = 'en';
  button.title = title;
  return button;
}

function correctButton({ correct }: Recorded): HTMLButtonElement {
  const button = smallButton('correct', 'Correct this caption');
  button.ariaLabel = 'Correct';
  button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 14l1-4 8-8 3 3-8 8z" /></svg>';
  button.onclick = () => correct();
  return button;
}

function playButton({ play }: Recorded): HTMLButtonElement {
  const button = smallButton('play', 'Play what the app heard');
  const show = (playing: boolean) => {
    button.textContent = playing ? '■' : '▶\uFE0E'; // or an iPhone makes a colourful picture of it
    button.ariaLabel = playing ? 'Stop' : 'Play'; // short, because screen readers read it out after every sentence
  };
  show(false);
  button.onclick = async () => {
    show(true);
    await play();
    show(false);
  };
  return button;
}

/** Without a mark, a text that was not translated looks as if the app had taken it for the other language. */
function render(caption: Caption, untranslated: boolean): HTMLLIElement {
  const item = document.createElement('li');
  markPerson(item, caption);
  item.dir = caption.lang === 'ar' ? 'rtl' : 'ltr'; // the only one of our languages that is written from the right
  if (!caption.final) {
    item.className = 'interim';
    item.ariaHidden = 'true';
  }
  const name = document.createElement('bdi');
  name.className = 'name';
  name.textContent = caption.name;
  const text = document.createElement('p');
  text.className = 'text';
  text.lang = caption.lang;
  if (caption.final) text.textContent = caption.text;
  else showUnfinished(text, caption.text);
  item.append(name, text);
  if (caption.at !== undefined) name.after(timeOf(new Date(caption.at)));
  if (untranslated) {
    const note = document.createElement('small');
    note.textContent = 'Not translated';
    item.classList.add('untranslated');
    item.append(note);
  }
  return item;
}

// As the reader is used to it: 14:32:05 or 2:32:05 PM.
const CLOCK = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });

function timeOf(date: Date): HTMLTimeElement {
  const time = document.createElement('time');
  time.dateTime = date.toISOString();
  time.dir = 'auto';
  time.textContent = CLOCK.format(date);
  time.title = DATE.format(date);
  return time;
}

const minuteOf = (item: HTMLElement) => item.querySelector('time')?.dateTime.slice(0, '2026-12-29T14:32'.length);

/** Words that stayed the same since the last update will probably stay. The rest is dimmed. */
function showUnfinished(element: HTMLElement, text: string): void {
  const before = element.textContent!;
  let same = 0;
  while (same < text.length && text[same] === before[same]) same++;
  if (same < text.length) same = text.lastIndexOf(' ', same) + 1 || same; // whole words, where there are spaces
  const unsure = document.createElement('span');
  unsure.className = 'unsure';
  unsure.textContent = text.slice(same);
  element.replaceChildren(text.slice(0, same), unsure);
}

const personIn = ({ speaker, voice }: Caption) => `${speaker} ${voice ?? 0}`;
function markPerson(item: HTMLElement, caption: Caption): void {
  item.dataset.speaker = personIn(caption);
  item.style.setProperty('--color', speakerColor(caption.color, caption.voice));
}

/** The server gives the first colours to the first people. So others at the same microphone get the last ones. */
export const speakerColor = (index: number, voice = 0) =>
  `var(--speaker-${(voice ? 7 - ((index + 2 * (voice - 1)) % 8) : index % 8) + 1})`;
