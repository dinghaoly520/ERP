/**
 * 供应商资格符合性比对·共享核心（提示词构建 + LLM 结构化判定解析）。
 *
 * 从 SupplierQualificationMatchService.analyze 抽出的纯函数模块：管理端比对
 * （供应商邀请·审核候选详情页）与后续供应商端自查共用同一套提示词与解析口径。
 * 稳定性契约在此收口：LLM 只输出结构化判定（status/evidenceType/refs/note），
 * 依据文本、结论、总结、风险提示由调用方按固定模板生成——提示词文本不得改动，
 * 否则两侧判定口径漂移。
 */

export interface QualificationMatchSupplierFace {
  name: string;
  businessScope: string;
  registeredCapital: string | null;
  enterpriseType: string | null;
  industry: string | null;
  region: string | null;
  qualifications: Array<{ name: string; type: string | null; validFrom: Date | null; validTo: Date | null; status: string }>;
  performances: Array<{ projectName: string; recordType: string | null; contractAmount: string | null; signDate: Date | null; clientName: string | null }>;
}

export interface QualificationMatchLlmItem {
  status: '符合' | '不符合' | '待核实';
  type: 'qualification' | 'scope' | 'performance' | 'capital' | 'none';
  refs: string[];
  note: string;
}

/** 证据类型（LLM 只能从中选择；对应固定句式模板） */
type EvidenceType = QualificationMatchLlmItem['type'];
const EVIDENCE_TYPES: EvidenceType[] = ['qualification', 'scope', 'performance', 'capital', 'none'];

/**
 * 构建比对提示词（system + user）。projectLabel 为「项目名（采购方式）」形态的
 * 项目标识；now 注入供资质过期标记（同一时间基准由调用方持有，供其过期统计复用）。
 */
export function buildQualificationMatchPrompts(
  projectLabel: string,
  requirements: string[],
  supplier: QualificationMatchSupplierFace,
  now: Date = new Date(),
): { system: string; user: string } {
  // 资质/业绩带固定编号（Q1…/P1…），LLM 引用时逐字复制名称——杜绝改写漂移
  const qualList = supplier.qualifications.map((q, i) => `Q${i + 1} ${q.name}${q.validTo ? `（有效期至 ${q.validTo.toISOString().slice(0, 10)}${q.validTo < now ? '，已过期' : ''}）` : '（长期有效）'}`);
  const perfList = supplier.performances.map((p, i) => `P${i + 1} ${p.projectName}${p.signDate ? `（${p.signDate.toISOString().slice(0, 10)}）` : ''}`);
  const user = [
    `采购项目：${projectLabel}`,
    '资格条件清单：',
    ...requirements.map((r, i) => `${i + 1}. ${r}`),
    '',
    '供应商库内资料：',
    `- 企业类型：${supplier.enterpriseType}${supplier.registeredCapital ? `；注册资本：${supplier.registeredCapital}` : ''}${supplier.industry ? `；所属行业：${supplier.industry}` : ''}`,
    `- 经营范围：${supplier.businessScope.slice(0, 1000)}`,
    ...(qualList.length ? ['- 资质清单：', ...qualList] : ['- 资质清单：（无）']),
    ...(perfList.length ? ['- 业绩清单：', ...perfList] : ['- 业绩清单：（无）']),
    '',
    '对每条资格条件输出一个判定对象，规则：',
    '- status：库内资料明确覆盖该要求=「符合」；有证据明确表明不满足（如资质已过期、注册资本低于门槛、经营范围明确不含）=「不符合」；仅是库内没有相关资料（未上传、未登记）=「待核实」，不得判「不符合」；',
    '- evidenceType：符合时选最主要依据类型——资质=qualification / 经营范围=scope / 业绩=performance / 注册资本=capital；不符合或待核实选 none；',
    '- refs：逐字复制上清单中的名称（不含 Q/P 编号），最多 2 个；evidenceType 为 none 时 refs 必须为空数组；严禁改写或编造清单中不存在的名称；',
    '- 已过有效期的资质不得作为「符合」依据；',
    '- note：一句话（15~40 字）说明该判定的比对逻辑（如「经营范围含钻探设备制造，覆盖第1条设备制造能力要求」），不得空泛复述状态；evidenceType 为 none 时说明缺什么材料。',
    '输出 json：{"items":[{"index":1,"status":"符合","evidenceType":"qualification","refs":["资质名称"],"note":"比对逻辑说明"}]}，items 与资格条件清单一一对应、顺序一致、数量相等。',
  ].join('\n');
  return {
    system: '你是采购资格审查审查员，只做逐条对照判定，严格按指定 json 结构输出，不添加任何解释。',
    user,
  };
}

/**
 * 解析 LLM 结构化判定并按资格条件顺序回填。数量不齐或序号越界时 throw
 * （调用方自行决定回退或降级）；非法枚举回退安全值（'待核实'/'none'）。
 */
export function parseQualificationMatchItems(
  // note 容 null：LLM JSON 可能回 null，解析段按「非字符串一律回空」防御
  ai: { items?: Array<{ index?: number; status?: string; evidenceType?: string; refs?: unknown; note?: string | null }> } | null | undefined,
  requirements: string[],
): QualificationMatchLlmItem[] {
  const parsed = (ai?.items ?? [])
    .map((it) => ({
      status: (['符合', '不符合', '待核实'].includes(String(it?.status)) ? it.status : '待核实') as QualificationMatchLlmItem['status'],
      type: (EVIDENCE_TYPES.includes(String(it?.evidenceType) as EvidenceType) ? it.evidenceType : 'none') as EvidenceType,
      refs: Array.isArray(it?.refs) ? it.refs.map((r) => String(r)).filter(Boolean).slice(0, 2) : [],
      note: typeof it?.note === 'string' ? it.note.trim().slice(0, 60) : '',
      index: Number(it?.index) || 0,
    }));
  if (parsed.length !== requirements.length || !parsed.every((p) => p.index >= 1 && p.index <= requirements.length)) {
    throw new Error(`LLM 判定数量不齐（${parsed.length}/${requirements.length}）`);
  }
  return requirements.map((_, i) => {
    const hit = parsed.find((p) => p.index === i + 1) ?? parsed[i];
    return { status: hit.status, type: hit.type, refs: hit.refs, note: hit.note };
  });
}
