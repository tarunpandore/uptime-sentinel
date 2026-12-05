import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();
collectDefaultMetrics({ register: registry });

export const httpRequestsTotal = new Counter({
  name: 'sentinel_http_requests_total',
  help: 'Total HTTP requests handled by the API',
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});

export const probeTotal = new Counter({
  name: 'sentinel_probes_total',
  help: 'Total uptime probes executed by workers',
  labelNames: ['target', 'outcome'],
  registers: [registry],
});

export const probeDurationSeconds = new Histogram({
  name: 'sentinel_probe_duration_seconds',
  help: 'End-to-end probe latency in seconds',
  labelNames: ['target'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const tlsCertExpiryDays = new Gauge({
  name: 'sentinel_tls_cert_expiry_days',
  help: 'Days remaining before the target TLS certificate expires',
  labelNames: ['target'],
  registers: [registry],
});
