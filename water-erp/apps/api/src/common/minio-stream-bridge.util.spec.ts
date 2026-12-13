import * as http from 'node:http';
import { PassThrough } from 'node:stream';
import * as Minio from 'minio';
import { attachMinioErrorBridge } from './minio-stream-bridge.util';

/**
 * 真实 minio@8.0.7 putObject 断流回归测试（Critical #1）：
 * minio@8.0.7 uploadStream（size > partSize）写成 `body.pipe(chunkier).on('error', reject)`，
 * 不监听源流 error；readAsBuffer（0 < size <= partSize）若源流早于挂载已 destroy(err) 亦永久挂起。
 * 本测试以真实 minio Client + 本地模拟 S3 HTTP 服务端验证 attachMinioErrorBridge 彻底消除挂死。
 */
describe('attachMinioErrorBridge（真实 minio@8.0.7 putObject 断流防挂死）', () => {
  let server: http.Server;
  let port: number;
  let initiatedMultipartCalls = 0;
  let completedMultipartCalls = 0;
  let singlePutCalls = 0;

  beforeEach(async () => {
    initiatedMultipartCalls = 0;
    completedMultipartCalls = 0;
    singlePutCalls = 0;
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      // 丢弃请求体避免连接卡住
      req.resume();
      req.on('end', () => {
        // 1. findUploadId: GET /bucket?uploads&prefix=...
        if (req.method === 'GET' && url.searchParams.has('uploads')) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end(
            '<?xml version="1.0" encoding="UTF-8"?><ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>test-bucket</Bucket><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>',
          );
          return;
        }
        // 2. initiateNewMultipartUpload: POST /bucket/key?uploads
        if (req.method === 'POST' && url.searchParams.has('uploads')) {
          initiatedMultipartCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end(
            '<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>test-bucket</Bucket><Key>k</Key><UploadId>up-1</UploadId></InitiateMultipartUploadResult>',
          );
          return;
        }
        // 3. uploadPart: PUT /bucket/key?partNumber=N&uploadId=up-1
        if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
          res.writeHead(200, { ETag: '"part-etag"' });
          res.end();
          return;
        }
        // 4. completeMultipartUpload: POST /bucket/key?uploadId=up-1
        if (req.method === 'POST' && url.searchParams.has('uploadId')) {
          completedMultipartCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end(
            '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>',
          );
          return;
        }
        // 5. single-shot PUT /bucket/key
        if (req.method === 'PUT') {
          singlePutCalls += 1;
          res.writeHead(200, { ETag: '"single-etag"' });
          res.end();
          return;
        }
        res.writeHead(200);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected address');
    port = addr.port;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function withDeadline<T>(promise: Promise<T>, ms = 3000): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      promise,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('DEADLOCK_TIMEOUT')), ms);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function mkRealClient(partSize = 5 * 1024 * 1024) {
    return new Minio.Client({
      endPoint: '127.0.0.1',
      port,
      useSSL: false,
      accessKey: 'test',
      secretKey: 'test',
      region: 'us-east-1',
      partSize,
      transportAgent: new http.Agent({ keepAlive: false }),
      retryOptions: { disableRetry: true },
    });
  }

  it('multipart（size > partSize）：流中途 destroy(err) 立即拒绝且绝不调用 completeMultipartUpload', async () => {
    const client = mkRealClient(5 * 1024 * 1024);
    const pt = attachMinioErrorBridge(new PassThrough());
    const size = 6 * 1024 * 1024; // > 5 MiB → 触发 minio uploadStream()

    const putPromise = client.putObject('test-bucket', 'k-mid', pt, size);
    // 等 minio 走完 findUploadId + initiateNewMultipartUpload 并 pipe 到 chunkier 后注入错误
    const injectTimer = setTimeout(() => {
      pt.write(Buffer.alloc(64 * 1024, 0xaa));
      pt.destroy(new Error('MID_STREAM_TAMPER'));
    }, 80);

    try {
      await expect(withDeadline(putPromise)).rejects.toThrow('MID_STREAM_TAMPER');
    } finally {
      clearTimeout(injectTimer);
    }
    expect(initiatedMultipartCalls).toBe(1);
    expect(completedMultipartCalls).toBe(0);
  });

  it('multipart（size > partSize）：流在 minio pipe 挂接前已 destroy(err) 仍立即拒绝、不挂死', async () => {
    const client = mkRealClient(5 * 1024 * 1024);
    const pt = attachMinioErrorBridge(new PassThrough());
    const size = 6 * 1024 * 1024;

    // 同步早于 findUploadId/initiateNewMultipartUpload 销毁
    pt.destroy(new Error('EARLY_MULTIPART_ERR'));

    await expect(
      withDeadline(client.putObject('test-bucket', 'k-early-mp', pt, size)),
    ).rejects.toThrow('EARLY_MULTIPART_ERR');
    expect(initiatedMultipartCalls).toBe(1);
    expect(completedMultipartCalls).toBe(0);
  });

  it('单次上传（0 < size <= partSize）：流在 readAsBuffer 挂接前已 destroy(err) 立即拒绝、不挂死', async () => {
    const client = mkRealClient(5 * 1024 * 1024);
    const pt = attachMinioErrorBridge(new PassThrough());
    pt.destroy(new Error('EARLY_SMALL_ERR'));

    await expect(
      withDeadline(client.putObject('test-bucket', 'k-early-sm', pt, 1024)),
    ).rejects.toThrow('EARLY_SMALL_ERR');
    expect(singlePutCalls).toBe(0);
  });
});
