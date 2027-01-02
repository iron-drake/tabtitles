// What LFM2 is asked, and how its answers become captions.

import type { Language } from '../../../shared/languages.ts';

const NAMES: Partial<Record<Language, string>> = { en: 'English', ja: 'Japanese' };

/** It has only learned this one instruction. */
export const question = (text: string, to: Language) =>
  `<|startoftext|><|im_start|>system\nTranslate to ${NAMES[to]}.<|im_end|>\n` +
  `<|im_start|>user\n${text.replaceAll('<|', '')}<|im_end|>\n<|im_start|>assistant\n`;

const ENDS = /[.!?。！？…]["”」』]?$/;

/** It has also learned from subtitles, where a dash means that somebody else speaks, and some have no capitals or full stops. */
export function tidy(translation: string, original: string, to: Language): string {
  let text = translation.replace(/\s+/g, ' ').trim().replace(/^[-–—] ?/, '').replace(/([.!?。！？]) ?[-–—] /g, '$1 ');
  if (!text) return '';
  if (!/^["“「『]/.test(original)) text = text.replace(/^["“「『]([^"“”「」『』]*)["”」』]$/, '$1');
  const end = ENDS.exec(original.trim())?.[0][0];
  if (end && !ENDS.test(text)) text += '?？'.includes(end) ? '?' : '.';
  if (to === 'ja') {
    text = text.replace(/\?/g, '？').replace(/!/g, '！').replace(/\.$/, '。');
    return text.replace(/([。！？]) /g, '$1');
  }
  if (!/\p{Lu}/u.test(text)) text = text.replace(/\bi\b/g, 'I').replace(/(?<=[.!?] )\p{Ll}/gu, (letter) => letter.toUpperCase());
  return text.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());
}
