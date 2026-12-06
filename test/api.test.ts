import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { Pool } from 'pg';

import { createApiApp, resolveClientId } from '../src/api';

describe('API routes & edge cases', () => {
  let server: http.Server;
  let baseUrl: string;
  let failDb = false;
  let lastInsertParams: unknown[] = [];

  const mockPool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (failDb) throw new Error('sensitive pg connection string leaked');
      if (sql.includes('INSERT INTO monitors')) {
        lastInsertParams = params;
        return {
          rows: [{ id: 1, name: params[0], url: params[1], interval_sec: params[2] }],
          rowCount: 1,
        };
      }
      if (sql.includes('DELETE FROM monitors')) {
        return { rows: [], rowCount: params[0] === 999 ? 0 : 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;

  before(async () => {
    const app = createApiApp({ pool: mockPool, redis: null });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('returns /health with security headers and no x-powered-by', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'ok');
  });

  it('reports /ready 200 when healthy and 503 when Postgres fails', async () => {
    const ok = await fetch(`${baseUrl}/ready`);
    assert.equal(ok.status, 200);
    const okBody = (await ok.json()) as { redis: string };
    assert.equal(okBody.redis, 'disabled');

    failDb = true;
    const down = await fetch(`${baseUrl}/ready`);
    assert.equal(down.status, 503);
    failDb = false;
  });

  it('exposes Prometheus metrics on /metrics', async () => {
    const res = await fetch(`${baseUrl}/metrics`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /sentinel_http_requests_total/);
  });

  it('validates POST /api/monitors inputs, blocks SSRF, and clamps interval', async () => {
    const missing = await fetch(`${baseUrl}/api/monitors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 400);

    const ssrf = await fetch(`${baseUrl}/api/monitors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    assert.equal(ssrf.status, 400);

    const created = await fetch(`${baseUrl}/api/monitors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'device-abc_123' },
      body: JSON.stringify({ url: 'https://example.com', intervalSec: 2 }),
    });
    assert.equal(created.status, 201);
    assert.equal(lastInsertParams[0], 'device-abc_123');
    assert.equal(lastInsertParams[3], 10);

    assert.equal(resolveClientId(undefined), 'default');
    assert.equal(resolveClientId('../bad!id'), 'badid');
  });

  it('validates IDs on GET/DELETE and hides raw 500 error details', async () => {
    const badId = await fetch(`${baseUrl}/api/monitors/0/checks`);
    assert.equal(badId.status, 400);

    const notFound = await fetch(`${baseUrl}/api/monitors/999`, { method: 'DELETE' });
    assert.equal(notFound.status, 404);

    failDb = true;
    const errRes = await fetch(`${baseUrl}/api/monitors`);
    assert.equal(errRes.status, 500);
    const errBody = (await errRes.json()) as { error: string };
    assert.equal(errBody.error, 'Internal server error');
    failDb = false;
  });
});
