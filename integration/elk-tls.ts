import { createServer } from 'node:https';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { elkCertificate, elkKey } from './elk-release.ts';

// Test-only TLS termination. No access log, query capture, or response persistence.
export async function tlsFixture(port: number, upstreamPort: number, upstreamHost?: string) {
  const sockets = new Set<Duplex>();
  const server = createServer({ key: await readFile(elkKey), cert: await readFile(elkCertificate) }, (req, res) => {
    const upstream = request({ hostname: '127.0.0.1', port: upstreamPort,
      method: req.method, path: req.url, headers: { ...req.headers,
        ...(upstreamHost ? { host: upstreamHost } : {}), 'x-forwarded-proto': 'https' } }, response => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    const upstream = connect(upstreamPort, '127.0.0.1', () => {
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n`);
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i].toLowerCase();
        upstream.write(`${key === 'host' && upstreamHost ? 'Host' : req.rawHeaders[i]}: ${key === 'host' && upstreamHost ? upstreamHost : req.rawHeaders[i + 1]}\r\n`);
      }
      upstream.write('\r\n'); upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
}
