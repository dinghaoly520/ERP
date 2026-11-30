/**
 * public-portal 信息门户 API 客户端 —— 基于 @water-erp/client 统一封装。
 * （2026-08 审计收敛：此前为本地复制的 fetchApi 副本之一。）
 *
 * 本门户对调用方抛普通 Error（保持既有 catch 行为不变）。
 */
import { createApiClient, toApiError } from '@water-erp/client';

const client = createApiClient({ portal: 'public' });

async function fetchApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await client.raw(path, init);
  if (!res.ok) {
    // 取文与共享客户端同一口径：后端规范错误体的中文消息照常带回；响应体不是接口响应时
    // （门户转发层、网关、WAF 的错误页）给中文兜底——此前兜底是 `API ${status}`，
    // 访客登记页显示成「提交失败：API 500」（2026-11-30 报错直出用户检查清单 漏点 7）。
    throw new Error((await toApiError(res, '服务暂时不可用，请稍后重试')).message);
  }
  return res.json();
}

export const api = {
  post: <T>(path: string, body: unknown) =>
    fetchApi<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
};
