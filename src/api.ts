import path from 'node:path';
import express, { Express, NextFunction, Request, Response } from 'express';
import { Pool } from 'pg';
import Redis from 'ioredis';

import { log } from './logger';
import { httpRequestsTotal, registry } from './metrics';
import { isBlockedHost } from './prober';

export interface ApiDeps {
  pool: Pool;
  redis: Redis | null;
}

/** Extracts a safe per-device client identifier from X-Client-Id (defaults to 'default'). */
export function resolveClientId(raw: unknown): string {
  if (typeof raw !== 'string') return 'default';
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : 'default';
}

/** Builds the Express app cleanly so it can be tested or mounted behind HTTP + WS. */
export function createApiApp({ pool, redis }: ApiDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.on('finish', () => {
      const route = req.route?.path ? String(req.route.path) : req.path;
      httpRequestsTotal.inc({
        method: req.method,
        route,
        status: String(res.statusCode),
      });
    });
    next();
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', uptimeSec: Math.round(process.uptime()) });
  });

  app.get('/ready', async (_req: Request, res: Response) => {
    try {
      await pool.query('SELECT 1');
      if (redis) await redis.ping();
      res.json({
        status: 'ready',
        postgres: 'up',
        redis: redis ? 'up' : 'disabled',
      });
    } catch (err) {
      res.status(503).json({
        status: 'not_ready',
        error: err instanceof Error ? err.message : 'Dependency check failed',
      });
    }
  });

  app.get('/metrics', async (_req: Request, res: Response) => {
    res.set('Content-Type', registry.contentType);
    res.end(await registry.metrics());
  });

  app.get('/api/monitors', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = resolveClientId(req.header('x-client-id'));
      const { rows } = await pool.query(
        'SELECT * FROM monitors WHERE client_id = $1 ORDER BY created_at DESC',
        [clientId],
      );
      res.json({ monitors: rows });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/monitors', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = resolveClientId(req.header('x-client-id'));
      const { name, url, intervalSec } = req.body || {};
      if (!url || typeof url !== 'string') {
        res.status(400).json({ error: 'url is required' });
        return;
      }

      let parsed: URL;
      try {
        parsed = new URL(url.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('Only http and https URLs are supported');
        }
        if (isBlockedHost(parsed.hostname)) {
          throw new Error('Private, loopback, and metadata addresses are blocked');
        }
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Invalid URL',
        });
        return;
      }

      const rawInterval = Number.parseInt(String(intervalSec ?? 30), 10);
      const safeInterval = Number.isNaN(rawInterval)
        ? 30
        : Math.min(Math.max(rawInterval, 10), 3600);
      const monitorName =
        typeof name === 'string' && name.trim().length > 0
          ? name.trim().slice(0, 80)
          : parsed.hostname;

      const { rows } = await pool.query(
        `INSERT INTO monitors (client_id, name, url, interval_sec)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (client_id, url) DO UPDATE SET name = EXCLUDED.name, interval_sec = EXCLUDED.interval_sec
         RETURNING *`,
        [clientId, monitorName, parsed.toString(), safeInterval],
      );
      res.status(201).json({ monitor: rows[0] });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/monitors/:id/checks', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = resolveClientId(req.header('x-client-id'));
      const id = Number.parseInt(String(req.params.id), 10);
      if (Number.isNaN(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid monitor id' });
        return;
      }
      const { rows } = await pool.query(
        `SELECT c.* FROM checks c
         INNER JOIN monitors m ON m.id = c.monitor_id
         WHERE c.monitor_id = $1 AND m.client_id = $2
         ORDER BY c.checked_at DESC LIMIT 50`,
        [id, clientId],
      );
      res.json({ checks: rows });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/monitors/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = resolveClientId(req.header('x-client-id'));
      const id = Number.parseInt(String(req.params.id), 10);
      if (Number.isNaN(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid monitor id' });
        return;
      }
      const result = await pool.query(
        'DELETE FROM monitors WHERE id = $1 AND client_id = $2',
        [id, clientId],
      );
      if (result.rowCount === 0) {
        res.status(404).json({ error: 'Monitor not found' });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  const webDir = path.resolve(__dirname, '..', '..', 'web');
  app.use(express.static(webDir));

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    log('error', 'unhandled API error', { error: err.message });
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
