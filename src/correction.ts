// The dialog in which people correct what the app has written. They know what they have said.

import { LIMITS, clean, type Caption } from '../shared/protocol.ts';
import type { Change, Span } from './speech/changes.ts';

export interface CorrectionEvents {
  /** What else they could have said in a part of a caption. */
  others(caption: Caption, doubt: Span): Promise<Change[]>;
  /** Without a text, the caption goes away. */
  correct(caption: Caption, text: string): void;
}

export class Correction {
  #dialog: HTMLElement;
  #about: HTMLElement;
  #others: HTMLElement;
  #input: HTMLTextAreaElement;
  #events: CorrectionEvents;
  /** What it is open for. */
  #opened: { caption: Caption } | undefined;

  constructor(dialog: HTMLElement, events: CorrectionEvents) {
    const find = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
    this.#dialog = dialog;
    this.#about = find('.about');
    this.#others = find('.others');
    this.#input = find('textarea');
    this.#events = events;
    find<HTMLFormElement>('form').onsubmit = (event) => {
      event.preventDefault();
      this.#save(this.#input.value);
    };
    find('.delete').onclick = () => this.#save('');
    this.#input.onkeydown = (event) => {
      // Japanese is typed with Enter as well. Safari says at the same time that it is over.
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      this.#save(this.#input.value);
    };
  }

  /** `doubt` is the part that they have tapped, if it was one. */
  open(caption: Caption, doubt?: Span): void {
    this.#opened = { caption };
    this.#input.value = caption.text;
    this.#input.lang = caption.lang;
    this.#input.dir = 'auto';
    this.#others.replaceChildren();
    this.#about.replaceChildren();
    this.#dialog.showPopover();
    // The keyboard of a phone would cover what else it could be.
    if (doubt && matchMedia('(pointer: coarse)').matches) this.#dialog.focus();
    else this.#input.focus();
    this.#input.setSelectionRange(doubt?.from ?? caption.text.length, doubt?.to ?? caption.text.length);
    if (doubt) void this.#offer(caption, doubt);
  }

  close(): void {
    this.#dialog.hidePopover();
  }

  async #offer(caption: Caption, doubt: Span): Promise<void> {
    const opened = this.#opened;
    const word = document.createElement('bdi');
    word.lang = caption.lang;
    word.textContent = caption.text.slice(doubt.from, doubt.to);
    this.#about.replaceChildren('What else could “', word, '” be…');
    const others = await this.#events.others(caption, doubt);
    if (this.#opened !== opened) return;
    if (others.length) this.#about.replaceChildren('Instead of “', word, '”:');
    else this.#about.replaceChildren('The app has no idea what else “', word, '” could be.');
    this.#others.replaceChildren(
      ...others.map(({ from, to, text }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text.trim() || 'Nothing';
        if (text.trim()) button.lang = caption.lang;
        button.onclick = () => this.#save(caption.text.slice(0, from) + text + caption.text.slice(to));
        return button;
      }),
    );
  }

  #save(typed: string): void {
    const { caption } = this.#opened!;
    const text = clean(typed, LIMITS.text);
    this.close(); // first, so that the focus is back where it was
    if (text !== caption.text) this.#events.correct(caption, text);
  }
}
