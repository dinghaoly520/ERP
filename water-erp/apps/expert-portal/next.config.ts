import type { NextConfig } from 'next';
import { apiOrigin } from '@water-erp/config';

const nextConfig: NextConfig = {
  // 允许局域网（平板/外部设备）访问 dev 服务器：否则 HMR websocket 只信任 localhost，
  // 非 localhost 主机连不上 HMR → dev 客户端运行时不 hydrate → 页面是死 SSR（登录原生提交、
  // useEffect 不跑）。生产构建无此问题。
  allowedDevOrigins: ["192.168.1.*", "10.20.145.*", "localhost"],
  // /api 经下方 rewrites 转发，回源等待上限不设就是 Next 内置的 30 秒——上游 30 秒内不回首字节即被掐断，
  // 回给浏览器的是英文的 Internal Server Error，页面上只剩「请求失败 (500)」（2026-11-30 报错直出用户检查清单 漏点 4）。
  // 评标端的同步重操作（Word 转 PDF 预览、报告生成）等槽最长 30 秒、单次转换最长 60 秒，首字节容易晚于 30 秒，
  // 故放宽到 300 秒（与后端单次大模型预算同量级）。
  experimental: {
    proxyTimeout: 300_000,
  },
  rewrites: async () => [
    { source: '/api/:path*', destination: `${apiOrigin()}/api/:path*` },
    // bug#163（2026-11-17）：门户同源 /socket.io 反代到 API（生产门户 vhost nginx 无此
    // location，由门户自身转发；proxy.ts 已放行）。两条 source 兼容带/不带尾斜杠；WS 升级
    // 过不了 rewrites——socket.io 自动降级留轮询（设计内降级）。
    { source: '/socket.io', destination: `${apiOrigin()}/socket.io` },
    { source: '/socket.io/:path*', destination: `${apiOrigin()}/socket.io/:path*` },
  ],
};

export default nextConfig;
