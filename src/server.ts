import http from 'node:http';
import Redis from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';

import { createApiApp } from './api';
import { loadConfig } from './config';
import { createPool, ensureSchema } from './db';
import { log } from './logger';

const CHANNEL = 'sentinel:events';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl, cfg.pgSsl);
  const redis = cfg.redisUrl
    ? new Redis(cfg.redisUrl, { maxRetriesPerRequest: null })
    : null;
  const sub = cfg.redisUrl
    ? new Redis(cfg.redisUrl, { maxRetriesPerRequest: null })
    : null;

  await ensureSchema(pool);

  const app = createApiApp({ pool, redis });
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'connected', ts: new Date().toISOString() }));
  });

  if (sub) {
    await sub.subscribe(CHANNEL);
    sub.on('message', (_channel, payload) => {
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(payload);
        }
      }
    });
  }

  server.listen(cfg.port, '0.0.0.0', () => {
    log('info', 'uptime-sentinel API listening', {
      port: cfg.port,
      redisEnabled: Boolean(redis),
      pgSsl: cfg.pgSsl,
    });
  });

  const shutdown = async (signal: string) => {
    log('info', 'shutting down API server', { signal });
    wss.close();
    server.close(async () => {
      await Promise.allSettled([
        sub ? sub.quit() : Promise.resolve(),
        redis ? redis.quit() : Promise.resolve(),
        pool.end(),
      ]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  log('error', 'fatal API startup error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
