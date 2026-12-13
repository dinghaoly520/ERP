import type { Readable, Writable } from 'node:stream';

function destroyOrEmitError(dest: NodeJS.WritableStream, err: Error): void {
  const w = dest as Writable;
  if (typeof w.destroy === 'function') {
    if (!w.destroyed) w.destroy(err);
  } else {
    w.emit('error', err);
  }
}

/**
 * 桥接 Readable 错误至 minio@8.0.7 putObject 的内部流消费者（uploadStream / readAsBuffer）：
 * - minio@8.0.7 uploadStream（size > partSize 时）写成 `body.pipe(chunkier).on('error', reject)`，
 *   未订阅源流 error，且 Node Readable.pipe 不转发 error 也不在源流 destroy(err) 时结束目标流，
 *   一旦源流报错（解密校验失败/磁盘读失败）将导致 putObject 永久挂死；
 * - 若源流在 minio 完成异步 findUploadId / initiateNewMultipartUpload 或 readAsBuffer 挂监听之前已报错，
 *   后续 pipe / on('error') 同样收不到已发出的错误而永久挂死。
 *
 * 本桥接：
 * 1. 立即订阅源流 error，记录首错并防止无监听器时触发 uncaughtException；
 * 2. 拦截 pipe(dest)：源流已错则 nextTick 销毁 dest；未错则追踪 dest 并在源流报错时立即 destroy(err)；
 * 3. 拦截 on/addListener/once('error', fn)：若源流已错则 nextTick 补派给新监听器（覆盖 readAsBuffer 晚挂场景）。
 */
export function attachMinioErrorBridge<T extends Readable>(stream: T): T {
  let streamErr: Error | null =
    (stream as { errored?: Error | null }).errored ?? null;
  const dests = new Set<NodeJS.WritableStream>();

  const captureAndForward = (err: unknown) => {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!streamErr) streamErr = error;
    for (const d of dests) {
      destroyOrEmitError(d, streamErr);
    }
    dests.clear();
  };

  stream.on('error', captureAndForward);

  const origPipe = stream.pipe.bind(stream);
  (stream as unknown as { pipe: Readable['pipe'] }).pipe = function patchedPipe<
    D extends NodeJS.WritableStream,
  >(dest: D, options?: { end?: boolean }): D {
    if (streamErr) {
      const captured = streamErr;
      process.nextTick(() => destroyOrEmitError(dest, captured));
      return dest;
    }
    dests.add(dest);
    const cleanup = () => dests.delete(dest);
    dest.once('close', cleanup);
    dest.once('finish', cleanup);
    return origPipe(dest, options);
  };

  const wrapRegister = (methodName: 'on' | 'addListener' | 'once') => {
    const orig = stream[methodName].bind(stream);
    (stream as unknown as Record<string, unknown>)[methodName] =
      function patchedRegister(
        event: string | symbol,
        listener: (...args: unknown[]) => void,
      ) {
        if (event === 'error' && streamErr) {
          const captured = streamErr;
          process.nextTick(() => listener(captured));
          return stream;
        }
        return orig(event, listener);
      };
  };
  wrapRegister('on');
  wrapRegister('addListener');
  wrapRegister('once');

  return stream;
}
