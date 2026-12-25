import { api } from '../api';
import type { ContractPerformanceProposalType } from '../contract-verify';

/**
 * 合同履约（spec docs/superpowers/specs/2026-12-25-contract-performance-design.md）：履约台账的接口封装。
 *
 * 接口前缀是复数 `/contracts`（contract.controller.ts）。台账节点复用既有 ContractFulfillment：
 * 「确认生成」的批量端点是 2026-12-25 新增（仅当合同尚无节点时可用），单条新增 / 更新是既有端点。
 * 写请求一律走 client.post——不用 raw：手动拼请求体漏了 Content-Type 会让空请求体 200 假成功，
 * 且 fetch 的 4xx 是 resolve、错误会被静默吞掉。
 *
 * 既有 updateFulfillment 只收 status / doneDate / note / proofAssetId / amount——节点名称、类型、到期日
 * 生成后不可改，也没有删除与「重新打开」（已完成的节点接口锁定）。要改内容走「标记异常 + 新增节点」。
 */

export type ContractPerformanceType = ContractPerformanceProposalType;

/** 类型标签（枚举值是英文，界面出字一律走这张表） */
export const CONTRACT_PERFORMANCE_TYPE_LABEL: Record<ContractPerformanceType, string> = {
  delivery: '交付',
  payment: '付款',
  acceptance: '验收',
  milestone: '履约节点',
};

export const CONTRACT_PERFORMANCE_TYPES: readonly ContractPerformanceType[] = ['delivery', 'payment', 'acceptance', 'milestone'];

export type ContractPerformanceStatus = 'pending' | 'done' | 'exception';

export const CONTRACT_PERFORMANCE_STATUS_LABEL: Record<ContractPerformanceStatus, string> = {
  pending: '待履约',
  done: '已完成',
  exception: '异常',
};

export interface ContractPerformanceNode {
  id: string;
  contractId: string;
  type: ContractPerformanceType;
  title: string;
  /** 接口回 ISO 时刻（接口按 UTC 零点落 YYYY-MM-DD）；展示与比较一律取日历日 */
  dueDate?: string | null;
  doneDate?: string | null;
  status: ContractPerformanceStatus;
  proofAssetId?: string | null;
  note?: string | null;
  createdAt: string;
}

export interface ContractPerformanceContract {
  id: string;
  contractCode: string;
  projectCode: string;
  projectManagementItemId?: string | null;
  supplierName: string;
  status: string;
  signedAssetId?: string | null;
  fulfillments: ContractPerformanceNode[];
  createdAt: string;
}

/** 核对表「确认生成」与手动新增共用的一条节点；到期日固定传 date 控件原文 YYYY-MM-DD（UTC 零点解析，无时区歧义） */
export interface ContractPerformanceItem {
  type: ContractPerformanceType;
  title: string;
  dueDate?: string | null;
  note?: string;
}

/** 按项目管理项（或项目编号）取合同及其履约节点；回多数组（多家中标 = 多份合同） */
export function listContractsByProject(params: { projectManagementItemId?: string; projectCode?: string }) {
  const q = new URLSearchParams();
  if (params.projectManagementItemId) q.set('projectManagementItemId', params.projectManagementItemId);
  if (params.projectCode) q.set('projectCode', params.projectCode);
  return api.get<ContractPerformanceContract[]>(`/contracts/by-project?${q.toString()}`);
}

/** 核对表「确认生成」：一次事务落成台账节点。合同已有节点时接口回 409 PERFORMANCE_ALREADY_GENERATED（追加走单条新增） */
export function batchFulfillments(
  contractId: string,
  items: ContractPerformanceItem[],
  source?: { promptVersion?: string; masterAttachmentId?: string },
) {
  return api.post<{ created: number }>(`/contracts/${encodeURIComponent(contractId)}/fulfillments/batch`, {
    items,
    ...(source ? { source } : {}),
  });
}

/** 手动新增一个节点 */
export function addFulfillment(contractId: string, item: ContractPerformanceItem) {
  return api.post<ContractPerformanceNode>(`/contracts/${encodeURIComponent(contractId)}/fulfillments`, item);
}

/** 更新节点：已完成（接口要求带履约证明）/ 标记异常 / 恢复待履约 / 改备注 */
export function updateFulfillment(
  contractId: string,
  fulfillmentId: string,
  data: { status?: ContractPerformanceStatus; doneDate?: string; note?: string; proofAssetId?: string },
) {
  return api.post<ContractPerformanceNode>(
    `/contracts/${encodeURIComponent(contractId)}/fulfillments/${encodeURIComponent(fulfillmentId)}`,
    data,
  );
}

/** 履约证明上传（合同文档类目，须本人上传；接口要求「完成节点」必须带证明文件） */
export function uploadContractPerformanceProof(
  file: File,
  opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
) {
  const body = new FormData();
  body.append('file', file);
  return api.upload<{ id: string; originalName: string } & Record<string, unknown>>('/upload?category=contract_document', body, opts);
}

/** 未终止合同下的待履约节点数——完成闸的镜像口径（接口闸查的是项目下全部未终止合同） */
export function countPendingPerformance(contracts: ContractPerformanceContract[] | null | undefined): number {
  if (!contracts) return 0;
  return contracts
    .filter((c) => c.status !== 'terminated')
    .flatMap((c) => c.fulfillments ?? [])
    .filter((f) => f.status === 'pending').length;
}

/** 能登记 / 修改节点的合同状态：已签署或履行中，且有签署版文件（与接口 assertContractCanPerform 同口径） */
export function contractCanPerform(contract: ContractPerformanceContract | null | undefined): boolean {
  if (!contract) return false;
  return (contract.status === 'signed' || contract.status === 'performing') && !!contract.signedAssetId;
}

/** 「合同履约」弹窗操作的目标合同：未终止的合同里优先能登记节点的，其次其余未终止的（多份合同取接口返回的首份） */
export function pickPerformanceContract(contracts: ContractPerformanceContract[] | null | undefined): ContractPerformanceContract | null {
  const live = (contracts ?? []).filter((c) => c.status !== 'terminated');
  return live.find((c) => contractCanPerform(c)) ?? live[0] ?? null;
}
