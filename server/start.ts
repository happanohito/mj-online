import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { createRoomRelay } from './rooms.ts';

const root = await realpath('dist');
const base = process.env.MJ_BASE_PATH || '/';
const host = process.env.MJ_BIND_HOST || '127.0.0.1';
const port = Number(process.env.PORT ?? process.env.MJ_PORT ?? 4173);
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.json': 'application/json',
};

const server = createServer(async (request, response) => {
  if (relay(request, response)) return;
  if (request.method !== 'GET' && request.method !== 'HEAD') return response.writeHead(405).end();
  try {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://local').pathname);
    if (base !== '/' && pathname + '/' === base) return response.writeHead(308, { Location: base }).end();
    if (!pathname.startsWith(base)) return response.writeHead(404).end();
    const file = await realpath(resolve(root, pathname.slice(base.length) || 'index.html'));
    if (!file.startsWith(root + sep)) return response.writeHead(404).end();
    const info = await stat(file);
    if (!info.isFile()) return response.writeHead(404).end();
    response.writeHead(200, {
      'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Content-Length': info.size,
    });
    if (request.method === 'HEAD') return response.end();
    const stream = createReadStream(file);
    stream.on('error', () => response.destroy());
    response.on('close', () => stream.destroy());
    stream.pipe(response);
  } catch {
    response.writeHead(404).end();
  }
});
const relay = createRoomRelay(server, base);
server.on('upgrade', (request, socket) => {
  if (request.url !== base + 'online/socket') socket.destroy();
});
server.listen(port, host, () => console.log(`麻雀を起動しました http://${host}:${port}${base}`));
