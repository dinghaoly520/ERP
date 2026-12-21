import type { NextConfig } from 'next';
import { securityHeaderRules } from '@water-erp/config';

const nextConfig: NextConfig = {
  // 安全响应头（2026-12-21）：清单只有一份，见 packages/config/src/security-headers.ts；要改清单改那里，别改这里
  poweredByHeader: false,
  headers: async () => securityHeaderRules(),
  allowedDevOrigins: ["192.168.1.*", "10.20.145.*", "localhost", "127.0.0.1"] // 裸 "*" 无效（66256e4e 同根），显式列表才能放行局域网 HMR,
  // /api 不在这里转发：2026-11-30 起由 src/app/api/[...path]/route.ts 流式转发——rewrite 转发在后端没起时
  // 只能回 Next 自带的英文 Internal Server Error，改由门户自己转发后回源失败才能回中文
  // （报错直出用户检查清单 5.4 第 1 条；转发逻辑与空闲上限见 src/lib/api-forward.ts）。
};

export default nextConfig;
