import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';

import { computeDaysRemaining, isBlockedHost, probeTarget } from '../src/prober';

describe('computeDaysRemaining', () => {
  it('returns whole days until expiry including negative for expired certs', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    assert.equal(computeDaysRemaining('2026-01-22T00:00:00Z', now), 21);
    assert.equal(computeDaysRemaining('2025-12-31T00:00:00Z', now), -1);
  });

  it('returns null for invalid dates', () => {
    assert.equal(computeDaysRemaining('not-a-date'), null);
  });
});

describe('isBlockedHost (SSRF guard)', () => {
  it('blocks loopback, RFC1918, cloud metadata, and IPv6 local addresses', () => {
    const blocked = [
      'localhost',
      'printer.local',
      '127.0.0.1',
      '10.0.1.5',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      '[::1]',
      'fe80::1',
      'fd12:3456::1',
    ];
    for (const host of blocked) {
      assert.equal(isBlockedHost(host), true, `Expected ${host} to be blocked`);
    }
  });

  it('allows public hosts and non-RFC1918 172.x ranges', () => {
    for (const host of ['example.com', '8.8.8.8', '172.15.255.1', '172.32.0.1']) {
      assert.equal(isBlockedHost(host), false, `Expected ${host} to be allowed`);
    }
  });
});

describe('probeTarget', () => {
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    process.env.ALLOW_PRIVATE_TARGETS = 'true';
    server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/ok' });
        res.end();
        return;
      }
      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('late');
          }
        }, 250);
        return;
      }
      res.writeHead(503);
      res.end('unavailable');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    delete process.env.ALLOW_PRIVATE_TARGETS;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('marks 2xx and 3xx responses as up and measures latency', async () => {
    const ok = await probeTarget(`${baseUrl}/ok`);
    assert.equal(ok.ok, true);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.error, null);
    assert.ok(ok.latencyMs >= 0);

    const redir = await probeTarget(`${baseUrl}/redirect`);
    assert.equal(redir.ok, true);
    assert.equal(redir.statusCode, 302);
  });

  it('marks 5xx responses as down with HTTP status error', async () => {
    const res = await probeTarget(`${baseUrl}/fail`);
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 503);
    assert.equal(res.error, 'HTTP 503');
  });

  it('handles request timeouts cleanly', async () => {
    const res = await probeTarget(`${baseUrl}/slow`, 40);
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, null);
    assert.match(res.error ?? '', /timed out/i);
  });

  it('rejects malformed URLs, unsupported protocols, and SSRF targets', async () => {
    const badProto = await probeTarget('ftp://example.com');
    assert.equal(badProto.ok, false);
    assert.match(badProto.error ?? '', /Unsupported protocol/);

    const badUrl = await probeTarget('not a url');
    assert.equal(badUrl.ok, false);

    delete process.env.ALLOW_PRIVATE_TARGETS;
    const ssrf = await probeTarget('http://169.254.169.254/latest/meta-data/');
    assert.equal(ssrf.ok, false);
    assert.match(ssrf.error ?? '', /Blocked private or metadata host/);
    process.env.ALLOW_PRIVATE_TARGETS = 'true';
  });
});
