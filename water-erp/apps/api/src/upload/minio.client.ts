import * as http from 'node:http';
import * as https from 'node:https';
import type * as net from 'node:net';
import type { Duplex } from 'node:stream';
import { Client } from 'minio';
import { Logger } from '@nestjs/common';

/**
 * MinIO 单例客户端。
 * 环境变量默认对齐 docker-compose.yml（localhost:9000, water_erp_minio/...dev, bucket=water-erp）。
 */
const logger = new Logger('MinioClient');

const MIN_PART_SIZE_MB = 5;
const MAX_PART_SIZE_MB = 512;
const DEFAULT_PART_SIZE_MB = 8;

function resolvePartSizeBytes(raw: string | undefined): number {
  const parsed = Number(raw);
  const mb =
    Number.isFinite(parsed) && parsed > 0
      ? Math.min(MAX_PART_SIZE_MB, Math.max(MIN_PART_SIZE_MB, Math.floor(parsed)))
      : DEFAULT_PART_SIZE_MB;
  return mb * 1024 * 1024;
}

function attachSocketIdleTimeout(stream: Duplex, timeoutMs: number): void {
  const socket = stream as net.Socket & { _httpMessage?: unknown };
  if (typeof socket.setTimeout !== 'function') return;
  socket.setTimeout(timeoutMs, () => {
    // 仅在存在在途 HTTP 请求时携带 ETIMEDOUT 销毁（让调用方收到明确超时异常）；
    // 池中空闲 keepAlive 连接静默销毁，避免在无请求监听器时触发 uncaughtException。
    const hasActiveRequest = Boolean(socket._httpMessage);
    if (hasActiveRequest) {
      const err = Object.assign(
        new Error(`Object storage socket idle timeout after ${timeoutMs}ms`),
        { code: 'ETIMEDOUT' },
      );
      socket.destroy(err);
    } else {
      socket.destroy();
    }
  });
}

/**
 * 构建带真实 socket 空闲超时的 MinIO transportAgent。
 * minio@8.0.7 无 setDefaultTimeout 方法，必须经 transportAgent 挂载 socket 超时：
 * - super 传入 timeout 确保 keepSocketAlive 回池时不把 socket.timeout 重置为 0（无限）；
 * - override reuseSocket 在连接复用出池时重设 socket.setTimeout(timeoutMs)，防止被服务端较短 Keep-Alive hint 覆写。
 */
export function createMinioTransportAgent(
  useSSL: boolean,
  timeoutMs: number,
): http.Agent {
  const baseOpts = {
    keepAlive: true,
    ...(timeoutMs > 0 ? { timeout: timeoutMs } : {}),
  };

  if (useSSL) {
    class TimeoutHttpsAgent extends https.Agent {
      override createConnection(
        options: https.RequestOptions,
        callback?: (err: Error | null, stream: Duplex) => void,
      ): Duplex | null | undefined {
        const socket = super.createConnection(options, callback);
        if (socket && timeoutMs > 0) {
          attachSocketIdleTimeout(socket, timeoutMs);
        }
        return socket;
      }

      override reuseSocket(socket: Duplex, req: http.ClientRequest): void {
        super.reuseSocket(socket, req);
        if (timeoutMs > 0 && typeof (socket as net.Socket).setTimeout === 'function') {
          (socket as net.Socket).setTimeout(timeoutMs);
        }
      }
    }
    return new TimeoutHttpsAgent(baseOpts);
  }

  class TimeoutHttpAgent extends http.Agent {
    override createConnection(
      options: http.ClientRequestArgs,
      callback?: (err: Error | null, stream: Duplex) => void,
    ): Duplex | null | undefined {
      const socket = super.createConnection(options, callback);
      if (socket && timeoutMs > 0) {
        attachSocketIdleTimeout(socket, timeoutMs);
      }
      return socket;
    }

    override reuseSocket(socket: Duplex, req: http.ClientRequest): void {
      super.reuseSocket(socket, req);
      if (timeoutMs > 0 && typeof (socket as net.Socket).setTimeout === 'function') {
        (socket as net.Socket).setTimeout(timeoutMs);
      }
    }
  }
  return new TimeoutHttpAgent(baseOpts);
}

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
// Node.js 定时器 signed 32-bit 上限，防极大值触发 TimeoutOverflowWarning
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;

/**
 * 解析 MinIO 单次请求超时（毫秒）：
 * 未配置、非有限数（NaN/Infinity）或向下取整 <= 0（含 0.5 等小于 1ms 的误配）一律回退默认 120_000ms，
 * 极大值钳位至 signed 32-bit 定时器上限。
 */
export function resolveRequestTimeoutMs(raw?: string): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_REQUEST_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(Math.floor(parsed), MAX_REQUEST_TIMEOUT_MS);
}

// 请求超时兜底（2026-11-20 终审 M3，2026-12-13 改真实 transportAgent）：
// 黑洞端点下副本写入/回退读不再无限挂到 OS TCP 超时。
// 默认 120s——500MB 大对象在慢链路也有余量；MINIO_REQUEST_TIMEOUT_MS 可覆盖（毫秒）。
export const MINIO_REQUEST_TIMEOUT_MS = resolveRequestTimeoutMs(
  process.env.MINIO_REQUEST_TIMEOUT_MS,
);

// 分片大小默认 8 MiB（minio@8 默认 64 MiB，20 路并发流式 putObject 仅分片缓冲即占 ~2.56GB；
// 降至 8 MiB 后分片缓冲降至 ~320MB，且满足 S3/MinIO 最小 5 MiB 与 10000 分片上限）。
export const MINIO_PART_SIZE_BYTES = resolvePartSizeBytes(
  process.env.MINIO_PART_SIZE_MB,
);

const useSSL = process.env.MINIO_USE_SSL === 'true';

export const minioClient = new Client({
  endPoint: process.env.MINIO_ENDPOINT || 'localhost',
  port: Number(process.env.MINIO_PORT || 9000),
  useSSL,
  accessKey: process.env.MINIO_ACCESS_KEY || 'water_erp_minio',
  secretKey: process.env.MINIO_SECRET_KEY || 'water_erp_minio_dev',
  partSize: MINIO_PART_SIZE_BYTES,
  transportAgent: createMinioTransportAgent(useSSL, MINIO_REQUEST_TIMEOUT_MS),
});

export const MINIO_BUCKET = process.env.MINIO_BUCKET || 'water-erp';

/**
 * 确保 bucket 存在，不存在则创建。应在应用启动时调用一次。
 */
export async function ensureBucket(): Promise<void> {
  const exists = await minioClient.bucketExists(MINIO_BUCKET);
  if (!exists) {
    await minioClient.makeBucket(MINIO_BUCKET, 'us-east-1');
    logger.log(`Bucket "${MINIO_BUCKET}" created`);
  } else {
    logger.log(`Bucket "${MINIO_BUCKET}" ready`);
  }
}
