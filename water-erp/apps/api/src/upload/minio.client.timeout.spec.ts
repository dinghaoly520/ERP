import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';

/**
 * 共享 minioClient 分片尺寸与请求超时契约（P0-2a + P1-4）：
 * 1. 默认 partSize=8 MiB（MINIO_PART_SIZE_MB 可覆盖，钳位 [5, 512] MiB），传真实 transportAgent；
 * 2. 黑洞 TCP 端点下真实触发 ETIMEDOUT（不再依赖 minio@8 不存在的 setDefaultTimeout）；
 * 3. keepAlive 空闲连接超时静默关闭，不抛 uncaughtException，后续复用正常 200。
 */
jest.mock('minio', () => {
  const Client = jest.fn().mockImplementation(() => ({}));
  return { Client };
});

describe('minio.client 分片尺寸与请求超时', () => {
  const savedEnv = {
    MINIO_PART_SIZE_MB: process.env.MINIO_PART_SIZE_MB,
    MINIO_REQUEST_TIMEOUT_MS: process.env.MINIO_REQUEST_TIMEOUT_MS,
    MINIO_USE_SSL: process.env.MINIO_USE_SSL,
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.clearAllMocks();
  });

  it('默认配置 partSize=8MiB、timeout=120s 并注入真实 http.Agent', () => {
    delete process.env.MINIO_PART_SIZE_MB;
    delete process.env.MINIO_REQUEST_TIMEOUT_MS;
    delete process.env.MINIO_USE_SSL;

    jest.isolateModules(() => {
      const mod = require('./minio.client');
      const { Client } = require('minio') as { Client: jest.Mock };
      expect(Client).toHaveBeenCalledTimes(1);
      const opts = Client.mock.calls[0][0];
      expect(mod.MINIO_PART_SIZE_BYTES).toBe(8 * 1024 * 1024);
      expect(mod.MINIO_REQUEST_TIMEOUT_MS).toBe(120_000);
      expect(opts.partSize).toBe(8 * 1024 * 1024);
      expect(opts.transportAgent).toBeInstanceOf(http.Agent);
      opts.transportAgent.destroy();
    });
  });

  it('MINIO_PART_SIZE_MB 显式覆盖生效，低于 5MiB 钳位至 5MiB、高于 512MiB 钳位至 512MiB', () => {
    process.env.MINIO_PART_SIZE_MB = '16';
    jest.isolateModules(() => {
      const mod = require('./minio.client');
      const { Client } = require('minio') as { Client: jest.Mock };
      expect(mod.MINIO_PART_SIZE_BYTES).toBe(16 * 1024 * 1024);
      const opts = Client.mock.calls[0][0];
      expect(opts.partSize).toBe(16 * 1024 * 1024);
      opts.transportAgent.destroy();
    });

    jest.clearAllMocks();
    process.env.MINIO_PART_SIZE_MB = '2';
    jest.isolateModules(() => {
      const mod = require('./minio.client');
      const { Client } = require('minio') as { Client: jest.Mock };
      expect(mod.MINIO_PART_SIZE_BYTES).toBe(5 * 1024 * 1024);
      const opts = Client.mock.calls[0][0];
      expect(opts.partSize).toBe(5 * 1024 * 1024);
      opts.transportAgent.destroy();
    });

    jest.clearAllMocks();
    process.env.MINIO_PART_SIZE_MB = '1024';
    jest.isolateModules(() => {
      const mod = require('./minio.client');
      const { Client } = require('minio') as { Client: jest.Mock };
      expect(mod.MINIO_PART_SIZE_BYTES).toBe(512 * 1024 * 1024);
      const opts = Client.mock.calls[0][0];
      expect(opts.partSize).toBe(512 * 1024 * 1024);
      opts.transportAgent.destroy();
    });
  });

  it('useSSL=true 时创建 https.Agent 实例', () => {
    const { createMinioTransportAgent } = require('./minio.client');
    const agent = createMinioTransportAgent(true, 1000);
    try {
      expect(agent).toBeInstanceOf(https.Agent);
    } finally {
      agent.destroy();
    }
  });

  it('Minor #4：MINIO_REQUEST_TIMEOUT_MS 拒绝负数、0、Infinity、NaN 并回退默认 120000ms，正有限数向下取整生效', () => {
    const { resolveRequestTimeoutMs } = require('./minio.client');
    expect(resolveRequestTimeoutMs(undefined)).toBe(120_000);
    expect(resolveRequestTimeoutMs('')).toBe(120_000);
    expect(resolveRequestTimeoutMs('0')).toBe(120_000);
    expect(resolveRequestTimeoutMs('-5000')).toBe(120_000);
    expect(resolveRequestTimeoutMs('Infinity')).toBe(120_000);
    expect(resolveRequestTimeoutMs('NaN')).toBe(120_000);
    expect(resolveRequestTimeoutMs('abc')).toBe(120_000);
    expect(resolveRequestTimeoutMs('0.5')).toBe(120_000);
    expect(resolveRequestTimeoutMs('0.0001')).toBe(120_000);
    expect(resolveRequestTimeoutMs('9007199254740991')).toBe(2_147_483_647);
    expect(resolveRequestTimeoutMs('30000')).toBe(30_000);
    expect(resolveRequestTimeoutMs('45000.9')).toBe(45_000);
  });

  it('真实 TCP 黑洞端口下在超时窗口内抛出 ETIMEDOUT 而非无限挂起（且异常文不含厂商名）', async () => {
    const { createMinioTransportAgent } = require('./minio.client');
    const actualMinio = jest.requireActual('minio') as typeof import('minio');

    const heldSockets = new Set<net.Socket>();
    const blackhole = net.createServer((sock) => {
      heldSockets.add(sock);
      sock.on('close', () => heldSockets.delete(sock));
      // 故意不回任何字节，模拟黑洞对象存储
    });
    await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
    let agent: http.Agent | undefined;
    try {
      const addr = blackhole.address();
      if (!addr || typeof addr === 'string') throw new Error('unexpected address');

      agent = createMinioTransportAgent(false, 250);
      const realClient = new actualMinio.Client({
        endPoint: '127.0.0.1',
        port: addr.port,
        useSSL: false,
        accessKey: 'test',
        secretKey: 'test',
        transportAgent: agent,
        retryOptions: { disableRetry: true },
      });

      const startedAt = Date.now();
      let caught: (Error & { code?: string }) | null = null;
      try {
        await realClient.bucketExists('test-bucket');
      } catch (err) {
        caught = err as Error & { code?: string };
      }
      const elapsed = Date.now() - startedAt;

      expect(caught).not.toBeNull();
      expect(caught?.code).toBe('ETIMEDOUT');
      expect(caught?.message).not.toMatch(/MinIO/i);
      expect(elapsed).toBeLessThan(1500);
    } finally {
      agent?.destroy();
      for (const s of heldSockets) s.destroy();
      await new Promise<void>((resolve) => blackhole.close(() => resolve()));
    }
  });

  it('空闲 keepAlive 连接超时真正回收（TCP 连接数 1→2，零 uncaughtException）且复用连接卡死仍触发 ETIMEDOUT', async () => {
    const { createMinioTransportAgent } = require('./minio.client');

    let connCount = 0;
    let stallNext = false;
    const heldRes: http.ServerResponse[] = [];
    const server = http.createServer((_req, res) => {
      if (stallNext) {
        heldRes.push(res);
        return; // 故意不回包，模拟复用连接上服务端卡死
      }
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
      res.end('ok');
    });
    server.on('connection', () => {
      connCount += 1;
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    let agent: http.Agent | undefined;
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('unexpected address');

      agent = createMinioTransportAgent(false, 200);
      const doGet = () =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            { hostname: '127.0.0.1', port: addr.port, path: '/', agent },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
              );
            },
          );
          req.on('error', reject);
          req.end();
        });

      // 1. 首次请求建立 TCP #1
      const r1 = await doGet();
      expect(r1).toEqual({ status: 200, body: 'ok' });
      expect(connCount).toBe(1);

      // 2. 立即发第 2 次请求，复用 TCP #1（不建新连接），此时服务端卡死 → 必须触发 ETIMEDOUT（非 timeout=0 挂死）
      stallNext = true;
      let reusedErr: (Error & { code?: string }) | null = null;
      let hangTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          doGet(),
          new Promise<never>((_, rej) => {
            hangTimer = setTimeout(() => rej(new Error('REUSED_SOCKET_HUNG')), 1500);
          }),
        ]);
      } catch (err) {
        reusedErr = err as Error & { code?: string };
      } finally {
        if (hangTimer) clearTimeout(hangTimer);
      }
      expect(connCount).toBe(1); // 确实复用了同一条 TCP 连接
      expect(reusedErr?.code).toBe('ETIMEDOUT');

      // 3. 恢复正常，发 r3 建立 TCP #2，随后空闲 > 200ms 令空闲池连接真正超时关闭，r4 须新建 TCP #3
      stallNext = false;
      const r3 = await doGet();
      expect(r3).toEqual({ status: 200, body: 'ok' });
      expect(connCount).toBe(2);

      await new Promise((r) => setTimeout(r, 350));

      const r4 = await doGet();
      expect(r4).toEqual({ status: 200, body: 'ok' });
      expect(connCount).toBe(3);
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const r of heldRes) r.destroy();
      agent?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
