import type { SupplierWithParts } from '@/components/supplier/registration-material-sections';

/**
 * 「临时转正」变更记录的载荷 → 展示（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）。
 *
 * 转正载荷自 2026-12-10 起是完整口径（与正式注册六步去掉身份与账号后同构，带 schemaVersion: 2）：
 * 审批人通过前要看到提交的全部资料——这里把它映射成注册审批详情的同一形状（SupplierWithParts），
 * 走同一份分节组件，不另写一套展示。值取自变更记录的 newValue（接口已做 PII 掩码），只读不改。
 * 不带版本号的是转正弹窗时期的旧形状记录（在审的照旧可批），没有完整数据，只给旧摘要。
 */
export const CONVERT_PAYLOAD_VERSION = 2;

type Row = Record<string, unknown>;

const text = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : typeof v === 'object' ? '' : String(v));
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x): x is Row => !!x && typeof x === 'object') : []);

/** 解析转正载荷；坏数据返回 null */
export function parseConvertPayload(raw: string | null | undefined): Row | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : null;
  } catch {
    return null;
  }
}

/** 旧形状（转正弹窗时期、无版本号）的待审记录：按旧口径展示与审批 */
export function isLegacyConvertPayload(raw: string | null | undefined): boolean {
  const p = parseConvertPayload(raw);
  return !!p && p.schemaVersion !== CONVERT_PAYLOAD_VERSION;
}

/** 主档里完整口径必填的文本项——缺一项就不是完整数据（审批会被后端拒），不出分节 */
const REQUIRED_MAIN_KEYS = [
  'enterpriseType', 'legalPerson', 'registeredAddress', 'businessScope', 'country', 'region',
  'detailedAddress', 'industry', 'establishedDate', 'companyProfile',
] as const;

/** 完整载荷 → 注册审批详情的同一形状；旧形状或不是完整数据返回 null */
export function convertPayloadToView(raw: string | null | undefined): SupplierWithParts | null {
  const p = parseConvertPayload(raw);
  if (!p || p.schemaVersion !== CONVERT_PAYLOAD_VERSION) return null;
  if (REQUIRED_MAIN_KEYS.some((k) => !text(p[k]))) return null;
  if (rows(p.contacts).length === 0 || rows(p.qualifications).length === 0 || !Array.isArray(p.performances)) return null;

  const contacts = rows(p.contacts).map((c, i) => ({
    id: `contact-${i}`, name: text(c.name), gender: text(c.gender) || null, phone: text(c.phone),
    idCard: text(c.idCard) || null, email: text(c.email) || null, position: text(c.position) || null, isPrimary: c.isPrimary === true,
  }));
  const qualifications = rows(p.qualifications).map((q, i) => ({
    id: `qual-${i}`, type: text(q.type), name: text(q.name), fileUrl: text(q.fileUrl),
    attachments: rows(q.attachments).map((a) => ({ name: text(a.name), url: text(a.url) })),
    validFrom: text(q.validFrom) || null, validTo: text(q.validTo) || null,
  }));
  const bankAccounts = rows(p.bankAccounts).map((b, i) => ({
    id: `bank-${i}`, accountName: text(b.accountName), bankName: text(b.bankName), bankBranch: text(b.bankBranch) || null,
    accountNo: text(b.accountNo), isDefault: b.isDefault === true,
  }));
  const performances = rows(p.performances).map((x, i) => ({
    id: `perf-${i}`, projectName: text(x.projectName), clientName: text(x.clientName) || null,
    contractAmount: text(x.contractAmount) || null, signDate: text(x.signDate) || null, description: text(x.description) || null,
    proofFiles: rows(x.proofFiles).map((f) => ({ name: text(f.name), url: text(f.url), ...(text(f.kind) ? { kind: text(f.kind) } : {}) })),
  }));

  // 只读投影：id/编号/状态等载荷里没有或不关心的字段给占位值（分节不展示它们）；企业名称不随转正变更
  const view = {
    id: '', userId: '', name: '', supplierNo: '', status: 'PENDING', createdAt: '', updatedAt: '',
    creditCode: text(p.creditCode) || null,
    enterpriseType: text(p.enterpriseType), legalPerson: text(p.legalPerson), legalPersonIdCard: text(p.legalPersonIdCard) || null,
    legalPersonPhone: text(p.legalPersonPhone) || null,
    registeredAddress: text(p.registeredAddress), detailedAddress: text(p.detailedAddress) || null, businessScope: text(p.businessScope),
    logoUrl: text(p.logoUrl) || null,
    country: text(p.country) || null, region: text(p.region) || null,
    registeredCapital: text(p.registeredCapital) || null, industry: text(p.industry) || null,
    establishedDate: text(p.establishedDate) || null, companyProfile: text(p.companyProfile) || null,
    companyEmail: text(p.companyEmail) || null, companyWebsite: text(p.companyWebsite) || null,
    socialInsuranceHeadcount: typeof p.socialInsuranceHeadcount === 'number' ? p.socialInsuranceHeadcount : null,
    tags: Array.isArray(p.tags) ? p.tags.map((t) => text(t)).filter(Boolean) : [],
    contacts, qualifications, bankAccounts, performances,
  };
  return view as unknown as SupplierWithParts;
}

/** 变更列表「原值 → 新值」里转正行的摘要 */
export function summarizeConvertPayload(raw: string | null | undefined): string {
  const p = parseConvertPayload(raw);
  if (!p) return raw ?? '—';
  const contacts = rows(p.contacts).length;
  const quals = rows(p.qualifications).length;
  if (p.schemaVersion !== CONVERT_PAYLOAD_VERSION) {
    return `转正资料（旧版，仅企业基本信息、联系人与资质）：联系人 ${contacts} 人 · 资质 ${quals} 项`;
  }
  const perfs = rows(p.performances).length;
  return `转正资料：联系人 ${contacts} 人 · 资质 ${quals} 项 · 业绩 ${perfs} 项`;
}
