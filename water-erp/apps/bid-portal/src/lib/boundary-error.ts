/** 错误边界页（路由段内的 error.tsx）显示的文案 */
export interface BoundaryErrorCopy {
  title: string;
  description: string;
  reference: string | null;
}

/**
 * 边界页只说固定的话：渲染期抛出的异常原文（多为英文技术串，如读取空值的属性）不上页面，
 * 原文由页面写进浏览器控制台供排查（2026-11-30 报错直出用户检查清单 漏点 5）。
 * 服务端渲染抛出的异常带错误编号，同一个编号与异常一起写进了服务端日志——页面给出编号，
 * 使用者报障时带上它，管理员就能按编号找到那一条。
 */
export function boundaryErrorCopy(error: Error & { digest?: string }): BoundaryErrorCopy {
  const digest = typeof error.digest === 'string' ? error.digest.trim() : '';
  return {
    title: '页面加载失败',
    description: '页面内容没能显示出来。可以点「重试」重新加载；如果反复出现，请联系管理员。',
    reference: digest ? `错误编号：${digest}` : null,
  };
}
