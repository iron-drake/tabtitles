// Serves the built site. Request paths are only ever looked up in a list made at startup, so no
// request can name another file.

import { createReadStream, readdirSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.xml': 'application/xml',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
};

export function staticFiles(root: string): (request: IncomingMessage, response: ServerResponse) => void {
  const sizes = new Map<string, number>();
  for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const stats = statSync(join(root, name));
    if (stats.isFile()) sizes.set(`/${name.replaceAll('\\', '/')}`, stats.size);
  }

  return (request, response) => {
    let path = request.url!.split('?')[0]!;
    if (path === '/') path = '/index.html';
    if (!sizes.has(path) || (request.method !== 'GET' && request.method !== 'HEAD')) {
      response.writeHead(404).end('Not found');
      return;
    }
    // The build puts a compressed copy next to most files.
    const brotli = sizes.has(`${path}.br`) && /\bbr\b/.test(String(request.headers['accept-encoding']));
    const file = brotli ? `${path}.br` : path;
    response.writeHead(200, {
      'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream',
      'Content-Length': sizes.get(file),
      ...(brotli && { 'Content-Encoding': 'br' }),
      Vary: 'Accept-Encoding',
      // Names under /assets/ contain a content hash; everything else may change between releases.
      'Cache-Control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    // Unlike .pipe(), this closes the file when the browser goes away, and a file that has
    // disappeared ends this one response instead of the whole server.
    pipeline(createReadStream(join(root, file)), response, () => {});
  };
}
