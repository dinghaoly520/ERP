import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  allowedDevOrigins: ["192.168.1.*", "10.20.145.*", "localhost"],
  // /api 不在这里转发：2026-11-30 起由 src/app/api/[...path]/route.ts 流式转发——rewrite 转发在后端没起时
  // 只能回 Next 自带的英文 Internal Server Error，改由门户自己转发后回源失败才能回中文
  // （报错直出用户检查清单 5.4 第 1 条；转发逻辑与空闲上限见 src/lib/api-forward.ts）。
};

export default nextConfig;
