import * as http from 'node:http';
import express = require('express');
import {
  parseTrustProxy,
  configureHttpServerTimeouts,
  DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
  DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS,
} from './trust-proxy.util';

async function getExpressReqIp(
  trustProxyValue: boolean | number | string,
  xffHeader: string,
): Promise<string> {
  const app = express();
  app.set('trust proxy', trustProxyValue);
  app.get('/ip', (req, res) => {
    res.json({ ip: req.ip });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected server address');
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          path: '/ip',
          method: 'GET',
          headers: { 'X-Forwarded-For': xffHeader },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        },
      );
      req.on('error', reject);
      req.end();
    });
    return JSON.parse(body).ip;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('parseTrustProxy', () => {
  it('returns loopback when undefined or blank', () => {
    expect(parseTrustProxy(undefined)).toBe('loopback');
    expect(parseTrustProxy('')).toBe('loopback');
    expect(parseTrustProxy('   ')).toBe('loopback');
  });

  it('coerces non-negative integer strings to number (Express 5 hop count)', () => {
    const one = parseTrustProxy('1');
    expect(one).toBe(1);
    expect(typeof one).toBe('number');

    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('0')).toBe(0);
    expect(parseTrustProxy(' 1 ')).toBe(1);
  });

  it('coerces boolean strings case-insensitively', () => {
    expect(parseTrustProxy('true')).toBe(true);
    expect(parseTrustProxy('TRUE')).toBe(true);
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('False')).toBe(false);
  });

  it('preserves named presets and IP/CIDR lists as trimmed strings', () => {
    expect(parseTrustProxy('loopback')).toBe('loopback');
    expect(parseTrustProxy('127.0.0.1, 10.0.0.0/8')).toBe('127.0.0.1, 10.0.0.0/8');
  });

  it('resolves X-Forwarded-For in real Express 5 when parsed as number vs broken string "1"', async () => {
    const fixedIp = await getExpressReqIp(parseTrustProxy('1'), '198.51.100.42');
    expect(fixedIp).toBe('198.51.100.42');

    // Control: raw string "1" is ignored by Express 5 compileTrust and falls back to socket peer
    const brokenIp = await getExpressReqIp('1', '198.51.100.42');
    expect(brokenIp).not.toBe('198.51.100.42');
  });
});

describe('configureHttpServerTimeouts', () => {
  it('applies 900s requestTimeout, 65s keepAliveTimeout, and headersTimeout > keepAliveTimeout by default', () => {
    const server = { requestTimeout: 300_000, keepAliveTimeout: 5_000, headersTimeout: 60_000 };
    const result = configureHttpServerTimeouts(server, {});
    expect(DEFAULT_HTTP_REQUEST_TIMEOUT_MS).toBe(900_000);
    expect(DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS).toBe(65_000);
    expect(result).toEqual({
      requestTimeout: 900_000,
      keepAliveTimeout: 65_000,
      headersTimeout: 66_000,
    });
    expect(server.requestTimeout).toBe(900_000);
    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
  });

  it('supports HTTP_REQUEST_TIMEOUT_MS=0 (unlimited) and explicit overrides', () => {
    const server = { requestTimeout: 300_000, keepAliveTimeout: 5_000, headersTimeout: 60_000 };
    const result = configureHttpServerTimeouts(server, {
      HTTP_REQUEST_TIMEOUT_MS: '0',
      HTTP_KEEP_ALIVE_TIMEOUT_MS: '120000',
    });
    expect(result.requestTimeout).toBe(0);
    expect(result.keepAliveTimeout).toBe(120_000);
    expect(result.headersTimeout).toBe(121_000);
  });

  it('falls back to defaults on invalid or negative env values', () => {
    const server = { requestTimeout: 300_000, keepAliveTimeout: 5_000, headersTimeout: 60_000 };
    const result = configureHttpServerTimeouts(server, {
      HTTP_REQUEST_TIMEOUT_MS: '-10',
      HTTP_KEEP_ALIVE_TIMEOUT_MS: 'not-a-number',
    });
    expect(result.requestTimeout).toBe(900_000);
    expect(result.keepAliveTimeout).toBe(65_000);
    expect(result.headersTimeout).toBe(66_000);
  });
});
