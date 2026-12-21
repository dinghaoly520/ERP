import type { NextConfig } from "next";
import { securityHeaderRules } from "@water-erp/config";

// 局域网访问的开发源（Turbopack HMR 白名单）——环境可覆盖：ALLOWED_DEV_ORIGINS="192.168.1.109,localhost"
const ALLOWED_DEV_ORIGINS = (process.env.ALLOWED_DEV_ORIGINS ?? "192.168.1.*,10.20.145.*,localhost,127.0.0.1")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  // 安全响应头（2026-12-21）：清单只有一份，见 packages/config/src/security-headers.ts；要改清单改那里，别改这里
  poweredByHeader: false,
  headers: async () => securityHeaderRules(),
  allowedDevOrigins: ALLOWED_DEV_ORIGINS,
  experimental: {
    serverActions: {
      bodySizeLimit: "500mb",
    },
    proxyClientMaxBodySize: 500 * 1024 * 1024,
    optimizePackageImports: ["lucide-react", "framer-motion"],
    serverComponentsHmrCache: true,
  },
  // ★ API proxy 已从 rewrites 迁移至 src/proxy.ts（Next 16 middleware 更名）——
  //    proxy 显式 fetch + Cookie/Header 全量透传，解决 rewrites 丢 Cookie 导致后端 401 的问题。
};

export default nextConfig;
