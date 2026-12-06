import http from 'node:http';
import Redis from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';

import { createApiApp, resolveClientId } from './api';
import { loadConfig } from './config';
import { createPool, ensureSchema } from './db';
import { log } from './logger';
import { EVENTS_CHANNEL, startWorker, WorkerHandle } from './worker';

interface ScopedSocket extends WebSocket {
  clientId?: string;
}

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

  const broadcast = (payload: string) => {
    let targetClientId: string | undefined;
    try {
      targetClientId = (JSON.parse(payload) as { clientId?: string }).clientId;
    } catch {
      targetClientId = undefined;
    }
    for (const rawClient of wss.clients) {
      const client = rawClient as ScopedSocket;
      if (client.readyState !== WebSocket.OPEN) continue;
      if (!targetClientId || client.clientId === targetClientId) {
        client.send(payload);
      }
    }
  };

  wss.on('connection', (socket: ScopedSocket, req) => {
    const url = new URL(req.url || '/ws', 'http://localhost');
    socket.clientId = resolveClientId(url.searchParams.get('clientId'));
    socket.send(JSON.stringify({ type: 'connected', ts: new Date().toISOString() }));
  });

  if (sub) {
    await sub.subscribe(EVENTS_CHANNEL);
    sub.on('message', (_channel, payload) => broadcast(payload));
  }

  // Run the prober in-process when explicitly enabled or on Render single-service free tier.
  const runInProcessWorker =
    process.env.ENABLE_IN_PROCESS_WORKER === 'true' ||
    (process.env.RENDER === 'true' && process.env.ENABLE_IN_PROCESS_WORKER !== 'false');

  let workerHandle: WorkerHandle | null = null;
  if (runInProcessWorker) {
    workerHandle = await startWorker({
      pool,
      pub: redis,
      onEvent: redis ? undefined : broadcast,
    });
  }

  server.listen(cfg.port, '0.0.0.0', () => {
    log('info', 'uptime-sentinel API listening', {
      port: cfg.port,
      redisEnabled: Boolean(redis),
      pgSsl: cfg.pgSsl,
      inProcessWorker: Boolean(workerHandle),
    });
  });

  const shutdown = async (signal: string) => {
    log('info', 'shutting down API server', { signal });
    if (workerHandle) await workerHandle.stop();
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
