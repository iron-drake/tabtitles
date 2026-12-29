// WebSocket endpoint at /ws. Checks what browsers send and hands it to the room.
// Attaches to any HTTP server: the production one in index.ts, or Vite's during development.

import type { Server } from 'node:http';
import type { Http2SecureServer } from 'node:http2';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { CLOSE, LIMITS, type ClientMessage, type MicState, type Sealed } from '../shared/protocol.ts';
import { Rooms, type Connection, type Member, type Room } from './rooms.ts';

const PING_MS = 20_000; // well under the 60 s idle timeout of common proxies
const JOIN_TIMEOUT_MS = 10_000;
/** Captions arrive a few times a second at most; allow bursts, for example after a reconnect. */
const MESSAGES_PER_SECOND = 20;
const MESSAGE_BURST = 100;
/** Give up on a browser that has stopped reading rather than buffer for it without limit. */
const MAX_BUFFERED_BYTES = 1_000_000;

export function attachRelay(server: Server | Http2SecureServer, rooms = new Rooms()): WebSocketServer {
  // A variable, because the published types do not know closeTimeout yet and reject it in a literal.
  const options = { noServer: true, maxPayload: 16 * 1024, closeTimeout: 5000 };
  const sockets = new WebSocketServer(options);
  sockets.on('connection', (socket) => serve(socket, rooms));
  server.on('upgrade', (request, socket, head) => {
    if (request.url?.split('?')[0] === '/ws') {
      sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws, request));
    } else if (server.listenerCount('upgrade') === 1) {
      socket.destroy(); // nobody else (such as Vite's reload socket) will answer it
    }
  });
  return sockets;
}

function serve(socket: WebSocket, rooms: Rooms): void {
  let joined: { room: Room; member: Member } | null = null;
  let asked = false;
  let alive = true;
  let budget = MESSAGE_BURST;
  let refilledAt = Date.now();

  const connection: Connection = {
    send(message) {
      if (socket.readyState !== socket.OPEN) return;
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) socket.terminate();
      else socket.send(JSON.stringify(message));
    },
    close: (code) => socket.close(code),
  };

  // Not a close code, which would tell a browser on a bad connection to give up.
  const joinTimeout = setTimeout(() => socket.terminate(), JOIN_TIMEOUT_MS);
  // Sent as an ordinary message, because page scripts cannot see protocol-level pings and also
  // need to notice when the connection has died.
  const pinger = setInterval(() => {
    if (!alive) return socket.terminate();
    alive = false;
    connection.send({ type: 'ping' });
  }, PING_MS);

  socket.on('message', (data, isBinary) => {
    alive = true;
    const now = Date.now();
    budget = Math.min(MESSAGE_BURST, budget + ((now - refilledAt) / 1000) * MESSAGES_PER_SECOND) - 1;
    refilledAt = now;
    if (budget < 0) return socket.close(CLOSE.TOO_FAST);

    const message = isBinary ? null : parse(data);
    if (!message) return socket.close(CLOSE.BAD_MESSAGE);
    if (message.type === 'mic') joined?.room.setMic(joined.member, message.mic);
    else if (message.type === 'caption') joined?.room.caption(joined.member, message);
    else if (message.type === 'terms') joined?.room.setTerms(message);
    else if (message.type !== 'pong') {
      // Everything else is only said once, at the beginning.
      if (asked) return socket.close(CLOSE.BAD_MESSAGE);
      asked = true;
      begin(message).catch((error) => {
        console.error('A room could not be opened.', error); // must not take the others with it
        socket.close(1011);
      });
    }
  });

  async function begin(message: Extract<ClientMessage, { type: 'create' | 'find' | 'join' }>): Promise<void> {
    if (message.type === 'create') {
      const { room, languages, terms } = message;
      if (await rooms.create(room, languages, terms)) connection.send({ type: 'room', found: { languages } });
      else socket.close(CLOSE.ROOM_FULL);
    } else if (message.type === 'find') {
      const languages = await rooms.find(message.room);
      connection.send({ type: 'room', found: languages ? { languages } : undefined });
    } else {
      clearTimeout(joinTimeout);
      const room = await rooms.open(message.room, message.languages, message.terms);
      if (socket.readyState !== socket.OPEN) return; // they did not wait
      const member = room?.join(connection, message.name, message.token);
      if (room && member) joined = { room, member };
      else socket.close(CLOSE.ROOM_FULL);
    }
  }

  socket.on('close', (code) => {
    clearTimeout(joinTimeout);
    clearInterval(pinger);
    // 1000 and 1001 are "closed" and "page went away"; anything else may be a network drop.
    joined?.room.leave(joined.member, connection, code === 1000 || code === 1001);
  });

  // A malformed frame emits 'error' and then 'close'. Without a listener it would end the process.
  socket.on('error', () => {});
}

const MIC_STATES: readonly MicState[] = ['off', 'loading', 'listening', 'speaking'];

const isSealed = (value: unknown, max: number): value is Sealed =>
  typeof value === 'string' && value.length <= max && /^[A-Za-z0-9+/]+=*$/.test(value);

/** Returns a well-formed message, or null. Never trust the sender's types. The browsers check what is encrypted. */
function parse(data: RawData): ClientMessage | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(data.toString());
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  switch (m.type) {
    case 'pong':
      return { type: 'pong' };
    case 'create':
    case 'find':
    case 'join': {
      if (typeof m.room !== 'string' || !LIMITS.roomPattern.test(m.room)) return null;
      if (m.type === 'find') return { type: 'find', room: m.room };
      if (!isSealed(m.languages, LIMITS.label)) return null;
      if (m.terms !== undefined && !isSealed(m.terms, LIMITS.content)) return null;
      if (m.type === 'create') return { type: 'create', room: m.room, languages: m.languages, terms: m.terms };
      if (!isSealed(m.name, LIMITS.label)) return null;
      const token = typeof m.token === 'string' && /^[\w-]{32}$/.test(m.token) ? m.token : undefined;
      return { type: 'join', room: m.room, name: m.name, token, languages: m.languages, terms: m.terms };
    }
    case 'terms':
      if (!isSealed(m.terms, LIMITS.content) || !Number.isSafeInteger(m.edits)) return null;
      return { type: 'terms', terms: m.terms, edits: m.edits as number };
    case 'mic': {
      const mic = MIC_STATES.find((s) => s === m.mic);
      return mic ? { type: 'mic', mic } : null;
    }
    case 'caption': {
      if (typeof m.id !== 'string' || !/^[\w-]{1,40}$/.test(m.id)) return null;
      if (m.content !== undefined && !isSealed(m.content, LIMITS.content)) return null;
      return { type: 'caption', id: m.id, content: m.content, final: m.final === true };
    }
    default:
      return null;
  }
}
