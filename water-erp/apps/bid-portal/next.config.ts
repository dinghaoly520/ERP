import type { NextConfig } from 'next';
import { apiOrigin } from '@water-erp/config';

const nextConfig: NextConfig = {
  allowedDevOrigins: ["192.168.1.*", "10.20.145.*", "localhost"],
  // /api 经下方 rewrites 转发，回源等待上限不设就是 Next 内置的 30 秒——上游 30 秒内不回首字节即被掐断，
  // 回给浏览器的是英文的 Internal Server Error，页面上只剩「请求失败 (500)」（2026-11-30 报错直出用户检查清单 漏点 4）。
  // 开评标现场的同步重操作（签字包生成、开标记录签字页）等槽最长 30 秒、单次 Word 转 PDF 最长 60 秒，
  // 首字节容易晚于 30 秒——被掐断时后端照常跑完，主持人却只看到失败。故放宽到 300 秒。
  experimental: {
    proxyTimeout: 300_000,
  },
  rewrites: async () => [
    { source: '/api/:path*', destination: `${apiOrigin()}/api/:path*` },
    // bug#163（2026-11-17）：门户同源 /socket.io 反代到 API（生产门户 vhost nginx 无此
    // location，由门户自身转发；proxy.ts publicPaths 已放行）。两条 source 兼容带/不带
    // 尾斜杠（旧版 socket.io-client 不补斜杠，API 网关已 addTrailingSlash:false 双形式兼容）。
    // WS 升级请求过不了 rewrites——socket.io 自动降级留轮询，功能完整（设计内降级）。
    { source: '/socket.io', destination: `${apiOrigin()}/socket.io` },
    { source: '/socket.io/:path*', destination: `${apiOrigin()}/socket.io/:path*` },
  ],
  // L4（2026-08-28）：旧开标大厅链接兼容重定向——工作区化后 /bid/open 路由被删，
  // 外部留存的旧链接（历史通知/归档材料/书签）404。has 命名捕获把查询参数 id 映射进
  // 目标路径；先匹配带 id（→工作区开标大厅 tab），再兜底无 id（→任务板）。
  // 用 config redirects 而非页面内 redirect()：后者 await searchParams 后触发已晚于
  // 流式首块 flush，会降级为 200+客户端跳转，对书签/链接预览不友好。
  redirects: async () => [
    {
      source: '/bid/open',
      has: [{ type: 'query', key: 'id', value: '(?<id>[^&]+)' }],
      destination: '/bid/project/:id?tab=open',
      permanent: false,
    },
    { source: '/bid/open', destination: '/bid', permanent: false },
  ],
};

export default nextConfig;
