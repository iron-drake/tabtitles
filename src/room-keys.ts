// What keeps the server from reading along. Everything that only the people in a room should know is encrypted here,
// with a key that is made from the room's code. The server only ever gets another number made from it, the room's id.

/** Without those that look alike (0 and o, 1 and l and i), and without vowels, so that no code contains a word. */
const CHARACTERS = '23456789bcdfghjkmnpqrstvwxyz';
/** 67 bits. With the slow step below, trying them all is out of reach, also for whoever has the server. */
export const CODE_LENGTH = 14;

/** Makes each guess expensive. Takes a fraction of a second, once per room. */
const ITERATIONS = 600_000;
/** Hides how long a text is, except roughly. */
const BLOCK_BYTES = 128;
const IV_BYTES = 12;

/** Count this up when any of this changes, so that old and new pages do not meet in one room. */
const VERSION = 'tabtitles room 1';

export interface RoomKeys {
  /** How the server calls the room. Nobody can find the code or the key from it. */
  id: string;
  /** `purpose` has to be the same for opening it, so that the server cannot pass off one thing as another. */
  seal(value: unknown, purpose: string): Promise<string>;
  /** Undefined if it was not sealed in this room for this purpose. Check the rest: people can send what they like. */
  open(sealed: string, purpose: string): Promise<unknown>;
}

export function newCode(): string {
  // From 2^32 numbers each, so that the first characters are not noticeably more likely.
  const numbers = crypto.getRandomValues(new Uint32Array(CODE_LENGTH));
  return inGroups(Array.from(numbers, (number) => CHARACTERS[number % CHARACTERS.length]).join(''));
}

const inGroups = (code: string) => code.replace(/(....)(?=.)/g, '$1-');

/** Accepts what people type on a phone or a Japanese keyboard: "Ｋ７ＭＱ　Ｘ２ＦＰ ９ｒｔｄ ｗ４". */
export function tidyCode(text: string): string {
  const latin = text.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) & 15)); // from Arabic and Persian
  return inGroups(latin.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, ''));
}

/** What is wrong with a tidy code, or nothing. */
export function problemWith(code: string): string {
  const characters = code.replaceAll('-', '');
  if (characters.length !== CODE_LENGTH) {
    return `A room code has ${CODE_LENGTH} letters and digits, but this has ${characters.length}.`;
  }
  const wrong = [...characters].find((character) => !CHARACTERS.includes(character));
  return wrong ? `Room codes never contain “${wrong}”. Check it again.` : '';
}

const known = new Map<string, Promise<RoomKeys>>();

/** Rejects with a message for people. */
export function roomKeys(code: string): Promise<RoomKeys> {
  let keys = known.get(code);
  if (!keys) known.set(code, (keys = derive(code)));
  return keys;
}

async function derive(code: string): Promise<RoomKeys> {
  const { subtle } = crypto;
  if (!subtle) throw new Error('Browsers only allow encryption on https:// pages, so rooms do not open on this address.');
  const bytes = new TextEncoder();
  const secret = await subtle.importKey('raw', bytes.encode(code.replaceAll('-', '')), 'PBKDF2', false, ['deriveBits']);
  const slow = { name: 'PBKDF2', hash: 'SHA-256', salt: bytes.encode(VERSION), iterations: ITERATIONS };
  const master = await subtle.importKey('raw', await subtle.deriveBits(slow, secret, 256), 'HKDF', false, ['deriveBits', 'deriveKey']);
  const use = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: bytes.encode(info) });
  const id = new Uint8Array(await subtle.deriveBits(use('id'), master, 128));
  const key = await subtle.deriveKey(use('key'), master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

  return {
    id: Array.from(id, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    async seal(value, purpose) {
      const text = bytes.encode(JSON.stringify(value));
      const padded = new Uint8Array(Math.ceil(text.length / BLOCK_BYTES) * BLOCK_BYTES).fill(0x20); // JSON may end in spaces
      padded.set(text);
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bytes.encode(purpose) }, key, padded);
      return toBase64(iv) + toBase64(new Uint8Array(encrypted));
    },
    async open(sealed, purpose) {
      try {
        const data = fromBase64(sealed);
        const algorithm = { name: 'AES-GCM', iv: data.subarray(0, IV_BYTES), additionalData: bytes.encode(purpose) };
        const text = await subtle.decrypt(algorithm, key, data.subarray(IV_BYTES));
        return JSON.parse(new TextDecoder().decode(text));
      } catch {
        return undefined;
      }
    },
  };
}

// Not Uint8Array.toBase64, which browsers have only had since 2025. 12 bytes need no "=", so two of these can be joined.
const toBase64 = (data: Uint8Array): string => btoa(Array.from(data, (byte) => String.fromCharCode(byte)).join(''));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
