import { BadRequestException } from '@nestjs/common';
import { blindIndexPii } from '../common/crypto/sm-field-crypto';
import { assertContactsArrayPhonesUnique, assertContactPhonesUnique, assertPrimaryContactMatchesAccount } from './contact-phone-unique';

/**
 * 临时供应商转正载荷校验（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）。
 *
 * 完整口径 = 正式注册六步向导去掉「身份与账号」后的全部必填项（:3004 转正复用同一套向导）：
 *   企业与业务（国别/行政区域/详细地址/体制类型/行业/成立日期/注册资本/简介…）
 *   + 联系人（六项全必填、须且只能 1 名主要联系人）
 *   + 资质（营业执照必传、每项须有文件）
 *   + 项目业绩（≥2 项、全字段必填、合同首页/目录页/签字盖章页 + 汇款或发票）
 *   + 企业信用（信用中国查询截图/纳税证明/社保缴纳证明 + 社保参保人数）。
 * 提交（门户）与审批应用两处共用这一把尺：提交时不完整当场拒，审批时不完整不得通过。
 * 存量在审的旧形状记录（无 schemaVersion，只带旧弹窗那几项）审批时按旧口径放行——
 * 「在审的申请不用管」（同日裁定），别让旧记录卡死在审批里。
 */

export const CONVERT_PAYLOAD_VERSION = 2;

/** 企业简介 ≥50 字下限的生效时点（2026-12-14 用户裁定「全链同尺」，北京时间当日零点）。
 *  转正审批对提交于该时点之前的在审记录豁免下限（2026-12-16 用户裁定「照旧可批」——待审期间不能重提、
 *  只能驳回，不豁免就把这批记录卡死在审批里）；该时点起新提交的记录，提交与审批两时点同尺。 */
export const COMPANY_PROFILE_MIN_EFFECTIVE_FROM = new Date('2026-12-14T00:00:00+08:00');

/** 完整口径下必须随转正提交的信用材料（与注册「企业信用」步同三名） */
export const CONVERT_REQUIRED_CREDIT_QUAL_TYPES = ['信用中国查询截图', '纳税证明', '社保缴纳证明', '失信被执行人及严重违法失信查询截图'] as const;
/** 业绩证明材料必须覆盖的用途：三张必传页 + 汇款/发票 */
const REQUIRED_PERF_PROOF_KINDS = ['contract_first', 'contract_toc', 'contract_sign', 'payment'] as const;

export interface ConvertBankAccountInput {
  accountName: string; bankName: string; bankBranch: string | null; accountNo: string; isDefault: boolean;
}
export interface ConvertContactInput {
  name: string; gender: string; phone: string; idCard: string; email: string; position: string; isPrimary: boolean;
}
export interface ConvertQualificationInput {
  type: string; name: string; fileUrl: string;
  attachments: { name: string; url: string }[];
  validFrom: string | null; validTo: string | null;
}
export interface ConvertPerformanceInput {
  projectName: string; clientName: string; contractAmount: string; signDate: string | null; description: string;
  proofFiles: { name: string; url: string; kind?: string }[];
}
export interface ConvertFullData {
  enterpriseType: string; legalPerson: string; legalPersonIdCard: string; registeredAddress: string; businessScope: string;
  creditCode: string; country: string; region: string; detailedAddress: string; industry: string;
  establishedDate: string; registeredCapital: string; companyProfile: string;
  logoUrl: string | null; legalPersonPhone: string | null; companyEmail: string | null; companyWebsite: string | null;
  socialInsuranceHeadcount: number; tags: string[];
  contacts: ConvertContactInput[];
  qualifications: ConvertQualificationInput[];
  bankAccounts: ConvertBankAccountInput[];
  performances: ConvertPerformanceInput[];
}

export interface ConvertValidationResult {
  /** true = 旧形状记录（只按旧口径校验过，不含完整数据） */
  legacy: boolean;
  data: ConvertFullData | null;
}

type Row = Record<string, unknown>;

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const isFilled = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x): x is Row => !!x && typeof x === 'object') : []);

const incomplete = (detail: string) =>
  new BadRequestException({ error: `转正资料不完整：${detail}`, code: 'INCOMPLETE_DATA' });

/** 主档文本项：缺失 → 点名 */
function requiredText(payload: Row, key: keyof ConvertFullData, label: string): string {
  const v = payload[key];
  if (!isFilled(v)) throw incomplete(`缺少${label}`);
  return text(v);
}

function dateText(v: unknown, label: string): string {
  if (!isFilled(v)) throw incomplete(`缺少${label}`);
  const s = text(v);
  if (!/^\d{4}-\d{2}-\d{2}/.test(s) || Number.isNaN(new Date(s).getTime())) {
    throw incomplete(`${label}格式不正确`);
  }
  return s.slice(0, 10);
}

/** 完整口径校验：逐项归一后返回可直接落库的数据 */
function assertFullPayload(payload: Row, opts?: { skipCompanyProfileMin?: boolean }): ConvertFullData {
  const data = {
    enterpriseType: requiredText(payload, 'enterpriseType', '企业类型'),
    legalPerson: requiredText(payload, 'legalPerson', '法定代表人'),
    legalPersonIdCard: requiredText(payload, 'legalPersonIdCard', '法定代表人身份证号'),
    registeredAddress: requiredText(payload, 'registeredAddress', '注册地址'),
    businessScope: requiredText(payload, 'businessScope', '经营范围'),
    creditCode: requiredText(payload, 'creditCode', '统一社会信用代码'),
    country: requiredText(payload, 'country', '国别'),
    region: requiredText(payload, 'region', '所属行政区域'),
    detailedAddress: requiredText(payload, 'detailedAddress', '详细地址'),
    industry: requiredText(payload, 'industry', '所属行业'),
    establishedDate: dateText(payload.establishedDate, '成立日期'),
    companyProfile: '',
    registeredCapital: '',
    logoUrl: text(payload.logoUrl) || null,
    legalPersonPhone: text(payload.legalPersonPhone) || null,
    companyEmail: text(payload.companyEmail) || null,
    companyWebsite: text(payload.companyWebsite) || null,
    socialInsuranceHeadcount: 0,
    tags: [] as string[],
    contacts: [] as ConvertContactInput[],
    qualifications: [] as ConvertQualificationInput[],
    bankAccounts: [] as ConvertBankAccountInput[],
    performances: [] as ConvertPerformanceInput[],
  };

  if (!/^[0-9A-Z]{18}$/.test(data.creditCode)) throw incomplete('统一社会信用代码格式不正确');
  if (!/^\d{17}[\dXx]$/.test(data.legalPersonIdCard)) throw incomplete('法定代表人身份证号格式不正确');
  data.legalPersonIdCard = data.legalPersonIdCard.toUpperCase();
  if (data.legalPersonPhone && !/^1[3-9]\d{9}$/.test(data.legalPersonPhone)) throw incomplete('法定代表人联系电话格式不正确');
  if (data.companyEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.companyEmail)) throw incomplete('公司邮箱格式不正确');

  const profile = requiredText(payload, 'companyProfile', '企业简介');
  // ≥50 下限（2026-12-14）：审批对裁定生效前提交的在审记录豁免（见 COMPANY_PROFILE_MIN_EFFECTIVE_FROM）；>1000 恒在
  if (!opts?.skipCompanyProfileMin && profile.length < 50) throw incomplete('企业简介不能少于 50 字');
  if (profile.length > 1000) throw incomplete('企业简介不能超过 1000 字');
  data.companyProfile = profile;

  // 入参是数字（向导口径）；审批复核时读到的是已归一的入库形态「数字万元」——两种都认（校验幂等）
  const capital = text(payload.registeredCapital).replace(/万元$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(capital) || Number(capital) <= 0) throw incomplete('注册资本须为正数字（最多两位小数）');
  data.registeredCapital = `${capital}万元`; // 与注册入库形态一致（DTO 自由文本，前端拼单位）

  const headcount = payload.socialInsuranceHeadcount;
  if (typeof headcount !== 'number' || !Number.isInteger(headcount) || headcount < 1) {
    throw new BadRequestException({ error: '转正资料不完整：社保参保人数须为正整数', code: 'INCOMPLETE_HEADCOUNT' });
  }
  data.socialInsuranceHeadcount = headcount;

  // 业务标签：去重去空后 2～8 个，每个 ≤20 字
  const tags = [...new Set((Array.isArray(payload.tags) ? payload.tags : []).map((t) => text(t)).filter(Boolean))];
  if (tags.length < 2 || tags.length > 8 || tags.some((t) => t.length > 20)) throw incomplete('业务标签须为 2 至 8 个');
  data.tags = tags;

  // 联系人：六项全必填、须且只能 1 名主要联系人（与注册向导同口径）
  const contacts = rows(payload.contacts);
  if (contacts.length === 0) throw incomplete('缺少联系人');
  const labelOf: Record<string, string> = { gender: '性别', phone: '手机号', idCard: '身份证号', email: '邮箱', position: '部门职务' };
  data.contacts = contacts.map((c, i) => {
    const name = text(c.name);
    if (!name) throw incomplete(`第 ${i + 1} 位联系人缺少姓名`);
    for (const key of ['gender', 'phone', 'idCard', 'email', 'position'] as const) {
      if (!isFilled(c[key])) throw incomplete(`联系人「${name}」缺少${labelOf[key]}`);
    }
    const phone = text(c.phone);
    const idCard = text(c.idCard).toUpperCase();
    const email = text(c.email);
    if (!/^1[3-9]\d{9}$/.test(phone)) throw incomplete(`联系人「${name}」手机号格式不正确`);
    if (!/^\d{17}[\dXx]$/.test(idCard)) throw incomplete(`联系人「${name}」身份证号须为 18 位`);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw incomplete(`联系人「${name}」邮箱格式不正确`);
    return { name, gender: text(c.gender), phone, idCard, email, position: text(c.position), isPrimary: c.isPrimary === true };
  });
  const primaries = data.contacts.filter((c) => c.isPrimary);
  if (primaries.length !== 1) throw incomplete('须指定且只能指定 1 名主要联系人');

  // 资质：营业执照必传；法定代表人身份证正反面齐；信用三样齐；其余每项须有文件
  const qualifications = rows(payload.qualifications);
  if (qualifications.length === 0) throw incomplete('缺少资质材料');
  data.qualifications = qualifications.map((q) => {
    const type = text(q.type);
    const name = text(q.name);
    const fileUrl = text(q.fileUrl);
    if (!type) throw incomplete('有资质材料未选择类型');
    if (!name) throw incomplete(`资质材料「${type}」缺少名称`);
    if (!fileUrl) throw incomplete(`资质材料「${type}」未上传文件`);
    const validFrom = isFilled(q.validFrom) ? dateText(q.validFrom, '资质有效期起') : null;
    const validTo = isFilled(q.validTo) ? dateText(q.validTo, '资质有效期止') : null;
    return {
      type, name, fileUrl, validFrom, validTo,
      attachments: rows(q.attachments).map((a) => ({ name: text(a.name), url: text(a.url) })).filter((a) => a.url),
    };
  });
  const byType = (type: string) => data.qualifications.filter((q) => q.type === type);
  if (byType('营业执照').length === 0) throw incomplete('缺少营业执照');
  const legalId = byType('法定代表人身份证')[0];
  if (!legalId) throw incomplete('缺少法定代表人身份证');
  if (legalId.attachments.length === 0) throw incomplete('法定代表人身份证须上传正反面');
  for (const type of CONVERT_REQUIRED_CREDIT_QUAL_TYPES) {
    if (byType(type).length === 0) throw incomplete(`缺少${type}`);
  }

  // 项目业绩：至少 2 项、全字段必填、三张必传页 + 汇款/发票（kind 与注册入库同构）
  const performances = rows(payload.performances);
  if (performances.length < 2) throw incomplete('须至少填写 2 项项目业绩');
  const perfLabel: Record<string, string> = { clientName: '客户名称', contractAmount: '合同金额', signDate: '签订日期', description: '项目描述' };
  data.performances = performances.map((p, i) => {
    const projectName = text(p.projectName);
    if (!projectName) throw incomplete(`第 ${i + 1} 项业绩缺少项目名称`);
    for (const key of ['clientName', 'contractAmount', 'signDate', 'description'] as const) {
      if (!isFilled(p[key])) throw incomplete(`业绩「${projectName}」缺少${perfLabel[key]}`);
    }
    const signDate = dateText(p.signDate, '签订日期');
    const proofFiles = rows(p.proofFiles).map((f) => ({ name: text(f.name), url: text(f.url), ...(text(f.kind) ? { kind: text(f.kind) } : {}) })).filter((f) => f.url);
    const kinds = new Set(proofFiles.map((f) => f.kind));
    for (const kind of REQUIRED_PERF_PROOF_KINDS) {
      if (!kinds.has(kind)) throw incomplete(`业绩「${projectName}」的证明材料不齐（须含合同首页、目录页、签字盖章页与银行汇款凭证或发票）`);
    }
    return { projectName, clientName: text(p.clientName), contractAmount: text(p.contractAmount), signDate, description: text(p.description), proofFiles };
  });

  // 银行账户：整块选填；填了则户名/开户银行/账号必填
  data.bankAccounts = rows(payload.bankAccounts).map((b) => {
    const accountName = text(b.accountName);
    const bankName = text(b.bankName);
    const accountNo = text(b.accountNo);
    if (!accountName || !bankName || !accountNo) throw incomplete('银行账户的户名、开户银行、账号为必填项');
    return { accountName, bankName, bankBranch: text(b.bankBranch) || null, accountNo, isDefault: b.isDefault === true };
  });

  return data;
}

/** 旧形状（转正弹窗时期）校验：沿用原有四道闸与错误码 */
function assertLegacyPayload(payload: Row): void {
  const { enterpriseType, legalPerson, registeredAddress, businessScope, creditCode, legalPersonIdCard, legalIdFileUrl } = payload;
  if (![enterpriseType, legalPerson, registeredAddress, businessScope].every((v) => v && String(v).trim())) {
    throw new BadRequestException({ error: '转正资料不完整，无法通过审批', code: 'INCOMPLETE_DATA' });
  }
  if (!creditCode || !/^[0-9A-Z]{18}$/.test(String(creditCode))) {
    throw new BadRequestException({ error: '统一社会信用代码格式不正确', code: 'INVALID_CREDIT_CODE' });
  }
  if (!legalPersonIdCard || !/^\d{17}[\dXx]$/.test(String(legalPersonIdCard))) {
    throw new BadRequestException({ error: '法定代表人身份证号缺失或格式不正确，无法通过审批', code: 'INVALID_LEGAL_ID_CARD' });
  }
  if (!legalIdFileUrl || !String(legalIdFileUrl).trim()) {
    throw new BadRequestException({ error: '缺少法定代表人身份证扫描件，无法通过审批', code: 'MISSING_LEGAL_ID_SCAN' });
  }
}

/**
 * 转正载荷校验入口。
 * - schemaVersion 为当前版本：按完整口径逐项校验并归一；
 * - 否则视为旧形状：allowLegacy（审批）时按旧口径放行，不允许（提交）时拒——新提交必须是完整数据。
 * - submittedAt（审批路径传记录的提交时点）：早于 COMPANY_PROFILE_MIN_EFFECTIVE_FROM 的在审记录豁免
 *   企业简介 ≥50 下限；不传（提交路径）或该时点起的不豁免。
 */
export function validateConvertToRegularPayload(
  payload: unknown,
  opts: { allowLegacy: boolean; submittedAt?: Date | null },
): ConvertValidationResult {
  const rec = (payload && typeof payload === 'object' ? payload : {}) as Row;
  if (rec.schemaVersion === CONVERT_PAYLOAD_VERSION) {
    const skipCompanyProfileMin = !!opts.submittedAt && opts.submittedAt < COMPANY_PROFILE_MIN_EFFECTIVE_FROM;
    return { legacy: false, data: assertFullPayload(rec, { skipCompanyProfileMin }) };
  }
  if (!opts.allowLegacy) {
    throw new BadRequestException({ error: '转正资料不完整：转为正式供应商须提供完整资料，请刷新页面后重新填写', code: 'INCOMPLETE_DATA' });
  }
  assertLegacyPayload(rec);
  return { legacy: true, data: null };
}

/**
 * 转正查重（提交与审批两处共用，提交时点即拦、审批时点复核——不信任提交后状态不漂移）：
 * - 法定代表人身份证号：不得用于其他供应商（自排除本供应商——转正填的多半就是临时注册时的同一个证）；
 * - 联系人身份证号：不得用于其他供应商（自排除本供应商现有联系人）；
 * - 联系人手机号：数组内不重复、主联系人全局唯一、额外联系人供应商内唯一、主联系人 = 账号手机号；
 * - 信用代码：仅在转正修正了代码时查重（供应商侧 + 登录名占用），同值不动。
 */
export async function assertConvertDuplicates(prisma: any, supplierId: string, data: ConvertFullData): Promise<void> {
  const legalIdx = blindIndexPii(data.legalPersonIdCard);
  if (legalIdx) {
    const dup = await prisma.supplier.findFirst({ where: { legalPersonIdCardIdx: legalIdx, NOT: { id: supplierId } }, select: { id: true } });
    if (dup) {
      throw new BadRequestException({ error: '该法定代表人身份证号已用于其他供应商注册', code: 'DUPLICATE_LEGAL_ID_CARD' });
    }
  }

  const contactIdIdx = [...new Set(data.contacts.map((c) => blindIndexPii(c.idCard)).filter((x): x is string => !!x))];
  if (contactIdIdx.length > 0) {
    const dup = await prisma.supplierContact.findFirst({
      where: { idCardIdx: { in: contactIdIdx }, NOT: { supplierId } },
      select: { id: true },
    });
    if (dup) {
      throw new BadRequestException({ error: '该联系人身份证号已用于其他供应商注册', code: 'DUPLICATE_CONTACT_ID_CARD' });
    }
  }

  assertContactsArrayPhonesUnique(data.contacts);
  await assertContactPhonesUnique(prisma, { supplierId, contacts: data.contacts });
  await assertPrimaryContactMatchesAccount(prisma, { supplierId, contacts: data.contacts });

  const cur = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { userId: true, creditCode: true } });
  if (!cur) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
  if (data.creditCode !== (cur.creditCode ?? '').trim()) {
    const dupSupplier = await prisma.supplier.findFirst({
      where: { creditCode: data.creditCode, NOT: { id: supplierId } },
      select: { id: true },
    });
    if (dupSupplier) throw new BadRequestException({ error: '该统一社会信用代码已被其他供应商占用', code: 'DUPLICATE_CREDIT_CODE' });
    const dupUser = await prisma.user.findFirst({
      where: { username: data.creditCode, role: 'supplier', NOT: { id: cur.userId } },
      select: { id: true },
    });
    if (dupUser) throw new BadRequestException({ error: '该统一社会信用代码已被其他账号占用为登录名', code: 'DUPLICATE_USERNAME' });
  }
}

/** 上传接口返回的文件地址形态（登录态与注册上传一致）：/api/upload/files/<文件记录 id> */
const FILE_URL_RE = /^\/api\/upload\/files\/([A-Za-z0-9_-]+)$/;

/** 转正载荷里的全部材料文件地址（资质主文件与附加材料、业绩证明材料） */
function fileUrlsOf(data: ConvertFullData): string[] {
  return [
    ...data.qualifications.flatMap((q) => [q.fileUrl, ...q.attachments.map((a) => a.url)]),
    ...data.performances.flatMap((p) => p.proofFiles.map((f) => f.url)),
    ...(data.logoUrl ? [data.logoUrl] : []),
  ];
}

/**
 * 材料文件归属闸：转正引用的每个文件都须是本账号上传的（登录态上传落 uploaderId）——
 * 防止把别人上传的文件编号填进自己的材料。地址形态不对或记录不存在同样拒。
 */
export async function assertConvertFilesOwned(prisma: any, userId: string, data: ConvertFullData): Promise<void> {
  const ids: string[] = [];
  for (const url of fileUrlsOf(data)) {
    const m = FILE_URL_RE.exec(url);
    if (!m) throw new BadRequestException({ error: '转正资料里有材料文件地址无效，请重新上传', code: 'CONVERT_FILE_NOT_OWNED' });
    ids.push(m[1]);
  }
  if (ids.length === 0) return;
  const assets = await prisma.fileAsset.findMany({ where: { id: { in: ids } }, select: { id: true, uploaderId: true } });
  const owned = new Set(assets.filter((a: { uploaderId: string | null }) => a.uploaderId === userId).map((a: { id: string }) => a.id));
  if (owned.size !== new Set(ids).size) {
    throw new BadRequestException({ error: '转正资料里有材料文件不属于本账号上传，请重新上传', code: 'CONVERT_FILE_NOT_OWNED' });
  }
}
