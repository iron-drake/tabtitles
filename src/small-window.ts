// A small window with the captions in one language. It stays on top of everything else, so that people can read along
// during a video call. Chrome, Edge and Firefox have that on computers, and Safari does not.

import type { Language, Pair } from '../shared/languages.ts';
import type { Caption } from '../shared/protocol.ts';
import { languageName } from './languages.ts';
import { Transcript } from './transcript.ts';

declare const documentPictureInPicture: { requestWindow(size: { width: number; height: number }): Promise<Window> };

/** In the beginning. People can change it, and browsers remember that. */
const SIZE = { width: 480, height: 240 };

export interface SmallWindowEvents {
  /** The last captions, for the moment when it opens. */
  captions(): Caption[];
  /** The first one is shown. */
  languages(): Pair;
  /** They have switched to this one. */
  switched(language: Language): void;
}

export class SmallWindow {
  #button: HTMLButtonElement;
  #events: SmallWindowEvents;
  #window: Window | undefined;
  #transcript: Transcript | undefined;

  /** `button` opens and closes it, and is hidden where that is not possible. */
  constructor(button: HTMLButtonElement, events: SmallWindowEvents) {
    this.#button = button;
    this.#events = events;
    button.hidden = !('documentPictureInPicture' in self);
    button.onclick = () => {
      if (this.#window) this.close();
      else this.#open().catch((error) => console.warn('The small window does not open.', error));
    };
  }

  async #open(): Promise<void> {
    const small = await documentPictureInPicture.requestWindow(SIZE);
    this.#window = small;
    this.#button.ariaPressed = 'true';
    const closed = new AbortController();
    small.addEventListener('pagehide', () => {
      closed.abort();
      if (this.#window !== small) return;
      this.#window = this.#transcript = undefined;
      this.#button.ariaPressed = 'false';
    });

    const { document: page } = small;
    page.title = 'Tabtitles';
    page.documentElement.lang = 'en';
    page.body.className = 'small';
    await Promise.all([...document.querySelectorAll('link[rel=stylesheet], style')].map((sheet) => copyInto(page.head, sheet)));
    page.body.append(document.querySelector<HTMLTemplateElement>('#small-window')!.content.cloneNode(true));
    const find = (selector: string) => page.querySelector<HTMLElement>(selector)!;
    for (const id of ['connection', 'mic', 'status-text', 'sound-status']) mirror(document.getElementById(id)!, find(`[data-copy-of=${id}]`), closed.signal);
    this.#transcript = new Transcript(find('.pane'));
    this.refresh();
    find('.language').onclick = () => {
      this.#events.switched(this.#events.languages()[1]);
      this.refresh();
    };
  }

  close(): void {
    this.#window?.close();
  }

  /** Begins again, because the languages are others now. */
  refresh(): void {
    if (!this.#window || !this.#transcript) return;
    const [shown, other] = this.#events.languages();
    this.#transcript.open(shown);
    for (const caption of this.#events.captions()) this.#transcript.show(caption, true);
    const button = this.#window.document.querySelector<HTMLElement>('.language')!;
    button.textContent = languageName(other);
    button.lang = other;
  }

  show(caption: Caption, isOld?: boolean): void {
    this.#transcript?.show(caption, isOld);
  }

  dropUnfinished(): void {
    this.#transcript?.dropUnfinished();
  }
}

/** Resolves when it is there, or the window would be without any design for a moment. */
function copyInto(head: HTMLElement, sheet: Element): Promise<void> {
  const copy = sheet.cloneNode(true) as HTMLElement;
  return new Promise((resolve) => {
    if (copy.matches('link')) copy.onload = copy.onerror = () => resolve();
    else resolve();
    head.append(copy);
  });
}

/** Keeps the copy of something on the page up to date. A click on it is one on the original. */
function mirror(original: HTMLElement, copy: HTMLElement, signal: AbortSignal): void {
  const update = () => {
    copy.textContent = original.textContent;
    copy.hidden = original.hidden;
    copy.style.cssText = original.style.cssText;
    copy.classList.toggle('on', original.classList.contains('on'));
  };
  update();
  const observer = new MutationObserver(update);
  observer.observe(original, { attributes: true, characterData: true, childList: true, subtree: true });
  signal.addEventListener('abort', () => observer.disconnect());
  copy.onclick = () => original.click();
}
