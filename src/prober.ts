import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export interface ProbeResult {
  url: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  tlsExpiryDays: number | null;
  tlsIssuer: string | null;
  error: string | null;
  checkedAt: string;
}

/** Rejects loopback, link-local (cloud metadata), and RFC1918 private targets to prevent SSRF. */
export function isBlockedHost(hostname: string): boolean {
  if (process.env.ALLOW_PRIVATE_TARGETS === 'true') return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host === '::1') return true;

  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }

  if (net.isIPv6(host)) {
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
      return true;
    }
  }
  return false;
}

/** Computes whole days remaining until a certificate's valid_to timestamp. */
export function computeDaysRemaining(validTo: string, nowMs = Date.now()): number | null {
  const expiryMs = Date.parse(validTo);
  if (Number.isNaN(expiryMs)) return null;
  return Math.floor((expiryMs - nowMs) / (1000 * 60 * 60 * 24));
}

/** Probes an HTTP/HTTPS target for availability, response latency, and TLS cert expiry. */
export function probeTarget(targetUrl: string, timeoutMs = 8000): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    let settled = false;
    let parsed: URL;

    try {
      parsed = new URL(targetUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported protocol: ${parsed.protocol}`);
      }
      if (isBlockedHost(parsed.hostname)) {
        throw new Error(`Blocked private or metadata host: ${parsed.hostname}`);
      }
    } catch (err) {
      resolve({
        url: targetUrl,
        ok: false,
        statusCode: null,
        latencyMs: 0,
        tlsExpiryDays: null,
        tlsIssuer: null,
        error: err instanceof Error ? err.message : 'Invalid URL',
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    let tlsExpiryDays: number | null = null;
    let tlsIssuer: string | null = null;

    const finish = (result: Omit<ProbeResult, 'url' | 'latencyMs' | 'checkedAt'>) => {
      if (settled) return;
      settled = true;
      const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1_000_000);
      resolve({
        url: targetUrl,
        latencyMs,
        checkedAt: new Date().toISOString(),
        ...result,
      });
    };

    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      parsed,
      { method: 'GET', timeout: timeoutMs },
      (res) => {
        res.resume();
        const code = res.statusCode ?? 0;
        finish({
          ok: code >= 200 && code < 400,
          statusCode: code,
          tlsExpiryDays,
          tlsIssuer,
          error: code >= 400 ? `HTTP ${code}` : null,
        });
      },
    );

    req.on('socket', (socket) => {
      if (socket instanceof tls.TLSSocket) {
        socket.on('secureConnect', () => {
          const cert = socket.getPeerCertificate();
          if (cert && cert.valid_to) {
            tlsExpiryDays = computeDaysRemaining(cert.valid_to);
            const rawIssuer = cert.issuer?.O || cert.issuer?.CN;
            tlsIssuer = Array.isArray(rawIssuer)
              ? rawIssuer[0] ?? null
              : rawIssuer || null;
          }
        });
      }
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      finish({
        ok: false,
        statusCode: null,
        tlsExpiryDays,
        tlsIssuer,
        error: err.message,
      });
    });

    req.end();
  });
}
