import type { NextConfig } from 'next';
import { apiOrigin, securityHeaderRules } from '@water-erp/config';

const nextConfig: NextConfig = {
  // 安全响应头（2026-12-21）：清单只有一份，见 packages/config/src/security-headers.ts；要改清单改那里，别改这里
  poweredByHeader: false,
  headers: async () => securityHeaderRules(),
  // 允许局域网（平板/外部设备）访问 dev 服务器：否则 HMR websocket 只信任 localhost，
  // 非 localhost 主机连不上 HMR → dev 客户端运行时不 hydrate → 页面是死 SSR（登录原生提交、
  // useEffect 不跑）。生产构建无此问题。
  allowedDevOrigins: ["192.168.1.*", "10.20.145.*", "localhost"],
  // /api 不在这里转发：2026-11-30 起由 src/app/api/[...path]/route.ts 流式转发——rewrite 转发在后端没起时
  // 只能回 Next 自带的英文 Internal Server Error，改由门户自己转发后回源失败才能回中文
  // （报错直出用户检查清单 5.4 第 1 条；转发逻辑与空闲上限 300 秒见 src/lib/api-forward.ts）。
  // 下面只剩 /socket.io：浏览器到门户这一段的连接升级请求进不了路由处理程序，只能由 Next 转发。
  experimental: {
    // rewrite 的回源等待上限，不设就是 Next 内置的 30 秒。现在只管 /socket.io 轮询——
    // engine.io 长轮询挂起至 pingInterval(25s) 才回包，30 秒上限容易腰斩，沿用 300 秒。
    proxyTimeout: 300_000,
  },
  rewrites: async () => [
    // bug#163（2026-11-17）：门户同源 /socket.io 反代到 API（生产门户 vhost nginx 无此
    // location，由门户自身转发；proxy.ts 已放行）。两条 source 兼容带/不带尾斜杠；WS 升级
    // 过不了 rewrites——socket.io 自动降级留轮询（设计内降级）。
    { source: '/socket.io', destination: `${apiOrigin()}/socket.io` },
    { source: '/socket.io/:path*', destination: `${apiOrigin()}/socket.io/:path*` },
  ],
};

export default nextConfig;
