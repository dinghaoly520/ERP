/**
 * 主体业绩的表单行 ⇄ 入库载荷（2026-12-10 从注册向导抽出共用）。
 *
 * 注册向导（注册 / 补正 / 转正三条提交路）与企业资料「主体业绩」变更编辑器共用这一份拆合逻辑——
 * 表单上三张必传页（合同首页 / 目录页 / 盖章签字页）各自一个页位，其他证明材料、银行汇款凭证或发票各一个列表；
 * 入库并进 proofFiles，用 kind 标记用途（contract_first / contract_toc / contract_sign / proof / payment），
 * 读取端按 name、url 平铺展示，kind 为增强字段、旧数据可以没有。
 */

export interface PerformanceProofFile { name: string; url: string; kind?: string }
export interface PerformanceRow {
  projectName: string;
  clientName: string;
  contractAmount: string;
  /** YYYY-MM-DD */
  signDate: string;
  description: string;
  contractFirstPage: PerformanceProofFile | null;
  contractTocPage: PerformanceProofFile | null;
  contractSignPage: PerformanceProofFile | null;
  extraProofs: PerformanceProofFile[];
  paymentProofs: PerformanceProofFile[];
}

const PAGE_KINDS = ["contract_first", "contract_toc", "contract_sign"] as const;

/** 业绩整行全空判定（提交时过滤；填了任意一项则整行按必填校验） */
export function isPerformanceRowEmpty(p: PerformanceRow): boolean {
  return !p.projectName.trim() && !p.clientName.trim() && !p.contractAmount.trim() && !p.signDate && !p.description.trim()
    && !p.contractFirstPage && !p.contractTocPage && !p.contractSignPage && p.extraProofs.length === 0 && p.paymentProofs.length === 0;
}

/** 表单行 → 入库 proofFiles：顺序固定为合同首页、目录页、盖章签字页、其他证明、汇款/发票 */
export function performanceProofFilesOf(p: PerformanceRow): PerformanceProofFile[] {
  return [
    ...(p.contractFirstPage ? [{ ...p.contractFirstPage, kind: "contract_first" }] : []),
    ...(p.contractTocPage ? [{ ...p.contractTocPage, kind: "contract_toc" }] : []),
    ...(p.contractSignPage ? [{ ...p.contractSignPage, kind: "contract_sign" }] : []),
    ...p.extraProofs.map((f) => ({ ...f, kind: "proof" })),
    ...p.paymentProofs.map((f) => ({ ...f, kind: "payment" })),
  ];
}

/**
 * 入库 → 表单行：按 kind 拆回三张页 / 其他证明 / 汇款发票。
 * 同一种页有多份时（旧变更编辑器对一份业绩可传多份任意文件）第一份进页位、其余进其他证明——不丢文件；
 * 没有 kind 的旧数据全部进其他证明。
 */
export function performanceRowFromStored(x: {
  projectName?: string | null; clientName?: string | null; contractAmount?: string | null;
  signDate?: string | null; description?: string | null; proofFiles?: PerformanceProofFile[] | null;
}): PerformanceRow {
  const files: PerformanceProofFile[] = Array.isArray(x.proofFiles) ? x.proofFiles.filter((f) => !!f && !!f.url) : [];
  const taken = new Set<PerformanceProofFile>();
  const page = (kind: string): PerformanceProofFile | null => {
    const f = files.find((item) => item.kind === kind && !taken.has(item));
    if (f) taken.add(f);
    return f ? { name: f.name ?? "", url: f.url } : null;
  };
  return {
    projectName: x.projectName ?? "", clientName: x.clientName ?? "", contractAmount: x.contractAmount ?? "",
    signDate: x.signDate ? String(x.signDate).slice(0, 10) : "", description: x.description ?? "",
    contractFirstPage: page("contract_first"), contractTocPage: page("contract_toc"), contractSignPage: page("contract_sign"),
    extraProofs: files.filter((f) => !taken.has(f) && f.kind !== "payment").map((f) => ({ name: f.name ?? "", url: f.url })),
    paymentProofs: files.filter((f) => f.kind === "payment").map((f) => ({ name: f.name ?? "", url: f.url })),
  };
}

/**
 * 新增业绩的注册口径检查（2026-12-10 用户裁定「变更时新增的业绩按注册新口径，存量不强制」）：
 * 全字段必填 + 合同首页、目录页、盖章签字页 + 银行汇款凭证或发票。返回缺项名称，空数组 = 齐全。
 */
export function missingForNewPerformance(p: PerformanceRow): string[] {
  const missing: string[] = [];
  if (!p.clientName.trim()) missing.push("业主/客户");
  if (!p.contractAmount.trim()) missing.push("合同金额");
  if (!p.signDate) missing.push("签订日期");
  if (!p.description.trim()) missing.push("业绩描述");
  if (!p.contractFirstPage) missing.push("合同首页");
  if (!p.contractTocPage) missing.push("目录页");
  if (!p.contractSignPage) missing.push("盖章签字页");
  if (p.paymentProofs.length === 0) missing.push("银行汇款凭证或发票");
  return missing;
}

/** 三张必传页的 kind（页位 label 用） */
export const PERFORMANCE_PAGE_KINDS = PAGE_KINDS;
