import { Pool } from 'pg';

export interface MonitorRecord {
  id: number;
  client_id: string;
  name: string;
  url: string;
  interval_sec: number;
  created_at: string;
  last_checked_at: string | null;
  last_ok: boolean | null;
  last_status_code: number | null;
  last_latency_ms: number | null;
  last_tls_expiry_days: number | null;
  last_error: string | null;
}

export interface CheckRecord {
  id: number;
  monitor_id: number;
  ok: boolean;
  status_code: number | null;
  latency_ms: number;
  tls_expiry_days: number | null;
  tls_issuer: string | null;
  error: string | null;
  checked_at: string;
}

export function createPool(connectionString: string, ssl = false): Pool {
  return new Pool({
    connectionString,
    ssl: ssl ? { rejectUnauthorized: false } : undefined,
    max: 10,
    idleTimeoutMillis: 30_000,
  });
}

/** Idempotent schema creation and migration for per-device monitor isolation. */
export async function ensureSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS monitors (
      id SERIAL PRIMARY KEY,
      client_id TEXT NOT NULL DEFAULT 'default',
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      interval_sec INTEGER NOT NULL DEFAULT 30,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_checked_at TIMESTAMPTZ,
      last_ok BOOLEAN,
      last_status_code INTEGER,
      last_latency_ms INTEGER,
      last_tls_expiry_days INTEGER,
      last_error TEXT
    );

    ALTER TABLE monitors ADD COLUMN IF NOT EXISTS client_id TEXT NOT NULL DEFAULT 'default';
    ALTER TABLE monitors DROP CONSTRAINT IF EXISTS monitors_url_key;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_monitors_client_url ON monitors (client_id, url);
    CREATE INDEX IF NOT EXISTS idx_monitors_client_created ON monitors (client_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS checks (
      id BIGSERIAL PRIMARY KEY,
      monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      ok BOOLEAN NOT NULL,
      status_code INTEGER,
      latency_ms INTEGER NOT NULL,
      tls_expiry_days INTEGER,
      tls_issuer TEXT,
      error TEXT,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_checks_monitor_checked
      ON checks (monitor_id, checked_at DESC);
  `);
}
