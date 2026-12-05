export interface AppConfig {
  port: number;
  databaseUrl: string;
  pgSsl: boolean;
  redisUrl: string;
  pollTickMs: number;
  tlsWarnDays: number;
  alertWebhookUrl: string;
}

/** Reads runtime configuration from environment variables with safe defaults. */
export function loadConfig(): AppConfig {
  const databaseUrl =
    process.env.DATABASE_URL ||
    'postgres://sentinel:sentinel@localhost:5432/uptime_sentinel';
  const pgSsl =
    process.env.PGSSL === 'true' ||
    databaseUrl.includes('render.com') ||
    databaseUrl.includes('sslmode=require');

  return {
    port: Number.parseInt(process.env.PORT || '3000', 10),
    databaseUrl,
    pgSsl,
    redisUrl: process.env.REDIS_URL ?? '',
    pollTickMs: Number.parseInt(process.env.POLL_TICK_MS || '5000', 10),
    tlsWarnDays: Number.parseInt(process.env.TLS_WARN_DAYS || '21', 10),
    alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || '',
  };
}
