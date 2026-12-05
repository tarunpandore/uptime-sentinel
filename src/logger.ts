export type LogLevel = 'info' | 'warn' | 'error';

/** Emits single-line JSON logs for journald, Docker logs, and CloudWatch/Loki ingestion. */
export function log(
  level: LogLevel,
  message: string,
  meta: Record<string, unknown> = {},
): void {
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...meta,
  });
  if (level === 'error') {
    process.stderr.write(entry + '\n');
  } else {
    process.stdout.write(entry + '\n');
  }
}
