import type { NextConfig } from 'next';
import { apiOrigin } from '@water-erp/config';

const nextConfig: NextConfig = {
  allowedDevOrigins: ["192.168.1.*", "10.20.145.*", "localhost", "127.0.0.1"], // 裸 "*" 无效（66256e4e 同根），显式列表才能放行局域网 HMR
  // /api 经下方 rewrites 转发，回源等待上限不设就是 Next 内置的 30 秒——超时即回英文的 Internal Server Error
  // （2026-11-30 报错直出用户检查清单 漏点 4）。大屏只有统计读取，放宽到 120 秒。
  experimental: {
    proxyTimeout: 120_000,
  },
  rewrites: async () => [
    { source: '/api/:path*', destination: `${apiOrigin()}/api/:path*` },
  ],
};

export default nextConfig;
