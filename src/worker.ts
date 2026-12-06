import { Pool } from 'pg';
import Redis from 'ioredis';

import { loadConfig } from './config';
import { createPool, ensureSchema, MonitorRecord } from './db';
import { log } from './logger';
import { probeDurationSeconds, probeTotal, tlsCertExpiryDays } from './metrics';
import { ProbeResult, probeTarget } from './prober';

export const EVENTS_CHANNEL = 'sentinel:events';

async function sendWebhookAlert(
  webhookUrl: string,
  monitor: MonitorRecord,
  result: ProbeResult,
  reason: string,
): Promise<void> {
  if (!webhookUrl) return;
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        service: 'uptime-sentinel',
        monitor: monitor.name,
        url: monitor.url,
        reason,
        statusCode: result.statusCode,
        tlsExpiryDays: result.tlsExpiryDays,
        checkedAt: result.checkedAt,
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    log('warn', 'webhook delivery failed', {
      monitorId: monitor.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface WorkerHandle {
  stop: () => Promise<void>;
}

/** Starts the polling loop using shared Postgres/Redis handles and returns a stop hook. */
export async function startWorker(deps: {
  pool: Pool;
  pub: Redis | null;
  onEvent?: (payload: string) => void;
}): Promise<WorkerHandle> {
  const cfg = loadConfig();
  const { pool, pub, onEvent } = deps;
  let stopping = false;

  log('info', 'uptime-sentinel worker started', {
    pollTickMs: cfg.pollTickMs,
    tlsWarnDays: cfg.tlsWarnDays,
  });

  const pollOnce = async () => {
    if (stopping) return;
    const { rows } = await pool.query<MonitorRecord>(
      `SELECT * FROM monitors
       WHERE last_checked_at IS NULL
          OR last_checked_at + (interval_sec || ' seconds')::interval <= NOW()
       ORDER BY last_checked_at ASC NULLS FIRST
       LIMIT 20`,
    );

    await Promise.all(
      rows.map(async (monitor) => {
        const result = await probeTarget(monitor.url);
        probeTotal.inc({ target: monitor.url, outcome: result.ok ? 'up' : 'down' });
        probeDurationSeconds.observe({ target: monitor.url }, result.latencyMs / 1000);
        if (result.tlsExpiryDays !== null) {
          tlsCertExpiryDays.set({ target: monitor.url }, result.tlsExpiryDays);
        }

        await pool.query(
          `INSERT INTO checks (monitor_id, ok, status_code, latency_ms, tls_expiry_days, tls_issuer, error, checked_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            monitor.id,
            result.ok,
            result.statusCode,
            result.latencyMs,
            result.tlsExpiryDays,
            result.tlsIssuer,
            result.error,
            result.checkedAt,
          ],
        );

        await pool.query(
          `UPDATE monitors
           SET last_checked_at = $2,
               last_ok = $3,
               last_status_code = $4,
               last_latency_ms = $5,
               last_tls_expiry_days = $6,
               last_error = $7
           WHERE id = $1`,
          [
            monitor.id,
            result.checkedAt,
            result.ok,
            result.statusCode,
            result.latencyMs,
            result.tlsExpiryDays,
            result.error,
          ],
        );

        const tlsExpiring =
          result.tlsExpiryDays !== null && result.tlsExpiryDays <= cfg.tlsWarnDays;

        if (!result.ok) {
          log('warn', 'monitor check failed', {
            monitor: monitor.name,
            url: monitor.url,
            error: result.error,
          });
          await sendWebhookAlert(cfg.alertWebhookUrl, monitor, result, result.error || 'Target down');
        } else if (tlsExpiring) {
          log('warn', 'tls certificate expiring soon', {
            monitor: monitor.name,
            url: monitor.url,
            tlsExpiryDays: result.tlsExpiryDays,
          });
          await sendWebhookAlert(
            cfg.alertWebhookUrl,
            monitor,
            result,
            `TLS cert expires in ${result.tlsExpiryDays} days`,
          );
        }

        const payload = JSON.stringify({
          type: 'check',
          clientId: monitor.client_id,
          monitorId: monitor.id,
          name: monitor.name,
          ...result,
        });
        if (pub) {
          await pub.publish(EVENTS_CHANNEL, payload);
        } else if (onEvent) {
          onEvent(payload);
        }
      }),
    );
  };

  await pollOnce();
  const timer = setInterval(() => {
    pollOnce().catch((err) => {
      log('error', 'worker poll cycle error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, cfg.pollTickMs);

  return {
    stop: async () => {
      stopping = true;
      clearInterval(timer);
    },
  };
}

async function runStandalone(): Promise<void> {
  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl, cfg.pgSsl);
  const pub = cfg.redisUrl
    ? new Redis(cfg.redisUrl, { maxRetriesPerRequest: null })
    : null;

  await ensureSchema(pool);
  const handle = await startWorker({ pool, pub });

  const shutdown = async (signal: string) => {
    log('info', 'shutting down worker', { signal });
    await handle.stop();
    await Promise.allSettled([
      pub ? pub.quit() : Promise.resolve(),
      pool.end(),
    ]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

if (require.main === module) {
  runStandalone().catch((err) => {
    log('error', 'fatal worker startup error', {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
