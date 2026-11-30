import type { NextConfig } from 'next';
import { apiOrigin } from '@water-erp/config';

const nextConfig: NextConfig = {
  allowedDevOrigins: ["192.168.1.*", "10.20.145.*", "localhost"],
  // /api 经下方 rewrites 转发，回源等待上限不设就是 Next 内置的 30 秒——上游 30 秒内不回首字节即被掐断，
  // 回给浏览器的是英文的 Internal Server Error（2026-11-30 报错直出用户检查清单 漏点 4）。
  // 本门户只有轻量读取，放宽到 120 秒。
  experimental: {
    proxyTimeout: 120_000,
  },
  rewrites: async () => [
    { source: '/api/:path*', destination: `${apiOrigin()}/api/:path*` },
  ],
};

export default nextConfig;
