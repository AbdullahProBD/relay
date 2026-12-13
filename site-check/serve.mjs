// Tiny static server for a built site, with clean URLs like Vercel's
// (/about serves about.html, unknown paths serve 404.html with status 404).
// Text files are gzipped when the browser asks, as Vercel and other hosts do.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.xml': 'application/xml', '.webmanifest': 'application/manifest+json',
};

async function isFile(p) { try { return (await stat(p)).isFile(); } catch { return false; } }

export function serve(dir, port = 0) {
  const root = resolve(dir);
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const safe = normalize(join(root, path));
    if (!safe.startsWith(root)) { res.writeHead(403).end(); return; }
    const tries = path.endsWith('/') ? [join(safe, 'index.html')] : [safe, safe + '.html', join(safe, 'index.html')];
    for (const f of tries) {
      if (await isFile(f)) {
        const type = types[extname(f).toLowerCase()] || 'application/octet-stream';
        let body = await readFile(f);
        const head = { 'content-type': type };
        if (/^(text\/|application\/(json|xml|manifest)|image\/svg)/.test(type) && /gzip/.test(req.headers['accept-encoding'] || '')) {
          body = gzipSync(body); head['content-encoding'] = 'gzip'; head.vary = 'Accept-Encoding';
        }
        res.writeHead(200, head);
        res.end(body);
        return;
      }
    }
    const nf = join(root, '404.html');
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    res.end((await isFile(nf)) ? await readFile(nf) : 'Not found');
  });
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok({ server, port: server.address().port })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { port } = await serve(process.argv[2] || 'dist', Number(process.argv[3] || 4173));
  console.log(`Serving on http://127.0.0.1:${port}`);
}
