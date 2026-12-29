import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';
import { defaultClientConditions, defineConfig, type Plugin } from 'vite';
import { attachRelay } from './server/relay.ts';
import { ISOLATION_HEADERS } from './shared/headers.ts';

/** `npm run dev` is one process: Vite serves the page, and this adds the caption relay to it. */
const relay: Plugin = {
  name: 'caption-relay',
  configureServer(server) {
    if (server.httpServer) attachRelay(server.httpServer);
  },
};

/** Writes a .br file next to each asset for the server to send: 39 MB of WebAssembly becomes 8 MB. */
const precompress: Plugin = {
  name: 'precompress',
  apply: 'build',
  async writeBundle({ dir }, bundle) {
    const files = Object.keys(bundle).filter((file) => /\.(html|js|mjs|css|svg|wasm)$/.test(file));
    await Promise.all(
      files.map(async (file) => {
        const path = join(dir!, file);
        const params = { [constants.BROTLI_PARAM_QUALITY]: file.endsWith('.wasm') ? 9 : 11 };
        await writeFile(`${path}.br`, await promisify(brotliCompress)(await readFile(path), { params }));
      }),
    );
  },
};

const SOURCE = [
  'public', 'server', 'shared', 'src', 'test', 'tools', 'index.html', 'vite.config.ts', 'tsconfig.json',
  'package.json', 'package-lock.json', 'Dockerfile', 'compose.yaml', '.dockerignore', '.gitignore', '.gitattributes',
  'LICENSE', 'README.md',
];

/** The licence wants whoever gets this page to be able to get its source code, so the page has a link to this file. */
const source: Plugin = {
  name: 'source-code',
  apply: 'build',
  async writeBundle({ dir }) {
    const archive = relative('', join(dir!, 'tabtitles-source.tar.gz')); // on Windows, some take "C:" for a computer
    // Without the name of the account that builds it.
    await promisify(execFile)('tar', ['--numeric-owner', '-czf', archive, '--exclude=tools/tinyasr/build', ...SOURCE]);
  },
};

/**
 * For search engines and link previews, which want whole addresses. For a site somewhere else:
 * `SITE_URL=https://example.org npm run build`. If it is empty, only some apps show no picture for a link.
 */
const { SITE_URL = 'https://tabtitles.com' } = process.env;
const siteUrl = SITE_URL && new URL(SITE_URL).origin;
const site: Plugin = {
  name: 'site-address',
  transformIndexHtml() {
    const meta = (property: string, content: string) => ({ tag: 'meta', attrs: { property, content } });
    const image = meta('og:image', `${siteUrl}/preview.png`);
    if (!siteUrl) return [image];
    return [image, meta('og:url', `${siteUrl}/`), { tag: 'link', attrs: { rel: 'canonical', href: `${siteUrl}/` } }];
  },
  generateBundle() {
    const file = (fileName: string, source: string) => this.emitFile({ type: 'asset', fileName, source });
    // Rooms have no addresses of their own that a search engine could find: a "#" is not sent to servers.
    file('robots.txt', `User-agent: *\nAllow: /\n${siteUrl && `\nSitemap: ${siteUrl}/sitemap.xml\n`}`);
    if (!siteUrl) return;
    const urls = `<url><loc>${siteUrl}/</loc></url>`;
    const schema = 'http://www.sitemaps.org/schemas/sitemap/0.9';
    file('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${schema}">${urls}</urlset>\n`);
  },
};

export default defineConfig({
  plugins: [relay, site, precompress, source],
  server: { headers: ISOLATION_HEADERS },
  // Without this, the build also contains a 27 MB variant of ONNX Runtime that nothing loads.
  resolve: { conditions: ['onnxruntime-web-use-extern-wasm', ...defaultClientConditions] },
  worker: { format: 'es' },
});
