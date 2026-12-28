// Production server: the built site from dist/ plus the caption relay, in one process.

import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ISOLATION_HEADERS } from '../shared/headers.ts';
import { redisStore } from './redis-store.ts';
import { attachRelay } from './relay.ts';
import { Rooms } from './rooms.ts';
import { staticFiles } from './static-files.ts';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
if (!existsSync(dist)) {
  console.error('dist/ is missing. Run "npm run build" first.');
  process.exit(1);
}

const serveFile = staticFiles(dist);
const server = createServer((request, response) => {
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) response.setHeader(name, value);
  serveFile(request, response);
});
server.maxConnections = 500; // 20 MB in all, but up to 1 MB each for browsers that have stopped reading
const { REDIS_URL } = process.env;
const rooms = new Rooms(REDIS_URL ? await redisStore(REDIS_URL) : undefined);
const sockets = attachRelay(server, rooms);

const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => console.log(`Tabtitles on http://localhost:${port}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    void rooms.copy(true);
    // 1012 "service restart": browsers reconnect by themselves once the new process is up.
    for (const socket of sockets.clients) socket.close(1012);
    setTimeout(() => process.exit(0), 1000);
  });
}
