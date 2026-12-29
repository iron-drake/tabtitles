// Keeps a copy of the rooms in Redis or anything compatible, such as Valkey, so that they survive a restart.

import { createClient } from '@redis/client';
import type { Store } from './rooms.ts';

/** After the server has last copied the room. */
const KEEP_ROOM_MS = 7 * 24 * 60 * 60_000;
/** Nobody waits longer than this for a room. */
const ANSWER_MS = 1000;
/** If everything has just been switched on, Redis may need a moment longer than this server. */
const START_MS = 5000;
/** Count this up when the stored values change. Those of the old version then expire by themselves. */
const KEY = 'tabtitles:1';

export async function redisStore(url: string, patience = START_MS): Promise<Store> {
  const client = createClient({
    url,
    RESP: 2, // every compatible server understands this one
    disableOfflineQueue: true,
    socket: { connectTimeout: ANSWER_MS * 2, reconnectStrategy: (retries) => Math.min(retries * 250, 5000) },
  });
  let isGone = false;
  const gone = (error: NodeJS.ErrnoException) => {
    const why = error.message || error.code; // there is no message if it has tried several addresses
    if (!isGone) console.error(`Redis does not answer, so for now the rooms are only in memory. ${why}`);
    isGone = true;
  };
  const back = () => {
    if (isGone) console.log('Redis answers again.');
    isGone = false;
  };
  client.on('error', gone);

  /** In time or not at all. The client has no limit for commands that it has already sent. */
  async function ask<T>(answer: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No answer within ${ANSWER_MS} ms.`)), ANSWER_MS);
    });
    try {
      const result = await Promise.race([answer, limit]);
      back();
      return result;
    } catch (error) {
      gone(error as Error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  const expiring = (ms: number) => ({ expiration: { type: 'PX', value: ms } }) as const;

  // It goes on trying for ever, so do not wait for that.
  const connected = client.connect().then(back, gone);
  await Promise.race([connected, new Promise((resolve) => setTimeout(resolve, patience))]);

  return {
    async load(id) {
      const [languages, terms, captions] = await ask(
        Promise.all([client.get(`${KEY}:room:${id}`), client.get(`${KEY}:terms:${id}`), client.get(`${KEY}:captions:${id}`)]),
      );
      if (languages === null) return undefined;
      return { languages, terms: terms ?? undefined, captions: JSON.parse(captions ?? '[]') };
    },
    async save(id, { languages, terms, captions }, keepCaptionsMs) {
      await ask(
        Promise.all([
          client.set(`${KEY}:room:${id}`, languages, expiring(KEEP_ROOM_MS)),
          terms && client.set(`${KEY}:terms:${id}`, terms, expiring(KEEP_ROOM_MS)),
          client.set(`${KEY}:captions:${id}`, JSON.stringify(captions), expiring(Math.max(1, Math.round(keepCaptionsMs)))),
        ]),
      );
    },
  };
}
