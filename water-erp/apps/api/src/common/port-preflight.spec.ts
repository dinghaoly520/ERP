import * as net from 'net';
import { ensurePortFree } from './port-preflight';

/** dev 叠树防护（2026-10-16）：listen 前探针——占用即快速失败，杜绝 EADDRINUSE 下 bootstrap 挂起半死 */

/**
 * 端口号向系统要，不写死（2026-12-10）。原先写死的 41234／41235 落在系统临时端口段里
 * （本机 32768–60999）：别的程序的外连随手可能拿它当本地端口，握着的时候探针就报占用，
 * 用例偶红（2026-12-09 推送前验证撞过一次）。即开即收一个 0 号端口，拿到的就是当下空闲的号。
 */
async function freePort(): Promise<number> {
  const probe = net.createServer().listen(0);
  await new Promise<void>((r) => probe.once('listening', () => r()));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

/** 起一个占位者，端口号同样由系统分配 */
async function listenOnFreePort(): Promise<{ holder: net.Server; port: number }> {
  const holder = net.createServer().listen(0);
  await new Promise<void>((r) => holder.once('listening', () => r()));
  return { holder, port: (holder.address() as net.AddressInfo).port };
}

const close = (server: net.Server) => new Promise<void>((r) => server.close(() => r()));

describe('ensurePortFree — listen 预检', () => {
  it('端口空闲 → resolve（探针即开即收）', async () => {
    await expect(ensurePortFree(await freePort())).resolves.toBeUndefined();
  });

  it('端口被占 → reject PORT_IN_USE（第二实例秒退的依据）', async () => {
    const { holder, port } = await listenOnFreePort();
    await expect(ensurePortFree(port)).rejects.toThrow(`PORT_IN_USE:${port}`);
    await close(holder);
  });

  it('占位者退出后 → 端口复检通过（不残留状态）', async () => {
    const { holder, port } = await listenOnFreePort();
    await close(holder);
    await expect(ensurePortFree(port)).resolves.toBeUndefined();
  });
});
