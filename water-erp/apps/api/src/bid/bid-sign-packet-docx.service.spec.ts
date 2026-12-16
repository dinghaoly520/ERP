import { BidSignPacketDocxService, SignPacketSnapshot } from './bid-sign-packet-docx.service';

const baseSnapshot: SignPacketSnapshot = {
  packageType: 'BID_SIGN_PACKET',
  packageVersion: 1,
  generatedAt: '2026-08-13T00:00:00.000Z',
  project: { name: '智慧水务大数据平台建设', projectCode: 'BID-1785051154799', procurementMethod: '公开招标', openTime: '2026-08-10T09:00:00.000Z', deadline: '2026-08-11T09:00:00.000Z', scope: '大数据平台建设', qualification: '无', budget: 5000000 },
  committee: [
    { expertId: 'e1', name: '周祥志', major: '综合', role: '正选', isLead: true, isPurchaserRepresentative: false, signInIp: '10.0.0.1', signInMeta: { userAgent: 'Chrome' }, confidentialityAgreedAt: '2026-08-12T01:00:00.000Z', disciplineAgreedAt: '2026-08-12T01:01:00.000Z', reportConfirmedAt: '2026-08-12T03:00:00.000Z', signedIn: true, aiConsentConfirmed: true, aiConsentAt: '2026-08-12T01:02:00.000Z', avoidanceConfirmed: false },
  ],
  leaderCoSignedAt: '2026-08-12T04:00:00.000Z',
  openingRecords: [{ supplierName: '重庆蜀通岩土工程有限公司', amount: '4800000', period: '90日历天', qualityTarget: '合格', bondStatus: '已缴纳', confirmStatus: 'CONFIRMED' }],
  bids: [{ supplierName: '重庆蜀通岩土工程有限公司', amount: '4800000', period: '90日历天', submittedAt: '2026-08-11T08:50:00.000Z' }],
  invalidBids: [],
  scoreStandard: [{ category: 'BUSINESS', name: '商务评分', maxScore: 20, points: ['商务要点1'] }],
  results: [{ supplierName: '重庆蜀通岩土工程有限公司', totalScore: 88.5, averageScore: 88.5, rank: 1, recommended: true, disqualified: false, bidPrice: 4800000 }],
  expertSheets: [{
    expertId: 'e1', name: '周祥志', major: '综合', role: '正选',
    rows: [{ supplierName: '重庆蜀通岩土工程有限公司', scoreItemName: '商务评分', category: 'BUSINESS', score: 18, passed: true, reason: null }],
    pointDecisions: [{ pointName: '商务要点1', supplierName: '重庆蜀通岩土工程有限公司', checked: true, awardedScore: 18 }],
    trace: { identityVerified: { ip: '10.0.0.1', meta: { userAgent: 'Chrome' }, at: '2026-08-12T00:00:00.000Z' }, confidentialityAgreedAt: '2026-08-12T01:00:00.000Z', disciplineAgreedAt: '2026-08-12T01:01:00.000Z', aiConsentAt: '2026-08-12T01:02:00.000Z', scoreSubmittedAt: '2026-08-12T02:00:00.000Z', scoreVerifiedAt: '2026-08-12T02:30:00.000Z', reportConfirmedAt: '2026-08-12T03:00:00.000Z', leaderCoSignedAt: '2026-08-12T04:00:00.000Z' },
  }],
  disputes: [],
  clarifications: [],
  motions: [],
};

/** docx 对象树（实测 docx@9.7.1）：所有节点继承 XmlComponent，内容只挂在公开的 root 数组；
 *  文本是 root 树中的裸 string 叶子。没有 children/rows/cells/text 等 getter。
 *  下面只遍历 .root：数组/对象 → 看其 .root；string 叶子 → 收集。 */
function textOf(children: any[]): string {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (node == null) return;
    if (typeof node === 'string') { out.push(node); return; }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'object' && Array.isArray((node as any).root)) walk((node as any).root);
  };
  children.forEach(walk);
  return out.join('');
}

/** 「十、评标过程其他说明」标题段的下一段全文（A-151 十节正文——修复轮1：逐字节全等断言的取段器） */
function sectionTenPara(children: any[]): string {
  const idx = children.findIndex(c => textOf([c]).startsWith('十、评标过程其他说明'));
  expect(idx).toBeGreaterThanOrEqual(0);
  return textOf([children[idx + 1]]);
}

describe('BidSignPacketDocxService', () => {
  let svc: BidSignPacketDocxService;
  beforeEach(() => { svc = new BidSignPacketDocxService(); });

  it('内容含 §42 十项法定表述、评标委员会成员声明六条与北京时间在线操作留痕数据', () => {
    const children = svc.buildChildren(baseSnapshot);
    const text = textOf(children);
    for (const keyword of [
      '评标报告', '基本情况和数据表', '资格要求', '评标委员会成员名单', '评标委员会负责人', '招标人代表',
      '开标记录', '四、符合要求的投标一览表', '五、否决投标的情况说明',
      '评标标准', '商务评审', '评分比较一览表',
      '八、经评审的投标人排序与推荐的中标候选人名单（含签订合同前要处理的事宜）',
      // 第八节标题载明的事宜：无附注时写明「无」（不与标题落空）
      '签订合同前要处理的事宜：无。',
      '澄清', '评标过程其他说明',
      '评标委员会成员声明', '评标委员会成员签字栏', '本人对投标人的独立评分', '周祥志', '商务评分', '在线操作留痕', '签字',
      '已确认',
      // 2026-12-14 签字页时间改北京时间（UTC +8，不再直出 ISO UTC 串）
      '2026-08-10 17:00:00',
      '2026-08-11 17:00:00',
      '2026-08-11 16:50:00',
      // 2026-09-18 完整性扩展：留痕表加「AI 辅助声明确认」行（aiConsentAt）
      'AI 辅助声明确认：2026-08-12 09:02:00',
      '评标委员会负责人末签：2026-08-12 12:00:00',
      // 《不同意见书》模板页（条例第五十三条第二款）：主体为评标委员会成员并含「和理由」
      '不同意见书（模板）',
      '《中华人民共和国招标投标法实施条例》第五十三条第二款',
      '对评标结果有不同意见的评标委员会成员应当以书面形式说明其不同意见和理由',
      '评标委员会成员拒绝在评标报告上签字又不书面说明其不同意见和理由的，视为同意评标结果',
      '不同意见和理由（由评标委员会成员本人书写）',
      '成员姓名',
      '成员签名',
      '留档照原图由系统存档',
    ]) {
      expect(text).toContain(keyword);
    }
    for (const forbidden of [
      '资质要求', '五、废标情况说明', '组长末签', '异议工单', '动议决议',
      'FileAsset', 'expert_signin_photo', '2026-08-12T01:02:00.000Z', '2026-08-12T04:00:00.000Z',
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it('N15/N16/N17：表决类型/逐票理由中文化、异议答复人、开标记录「开标异议」列入纸质文本', () => {
    const snap = {
      ...baseSnapshot,
      openingRecords: [
        ...baseSnapshot.openingRecords,
        { supplierName: '乙公司', amount: '470', period: '90日历天', qualityTarget: '合格', bondStatus: '已缴纳', confirmStatus: '供应商提出异议', objectionReason: '唱标金额与密封报价不符' },
      ],
      disputes: [
        { expertName: '王工', type: '程序', title: '评分口径异议', content: '商务分计算有误', status: 'resolved', response: '采纳，商务分按复核后分数重算', createdAt: '2026-11-01T00:00:00Z', resolvedBy: '主持人甲', resolvedAt: '2026-11-02T00:00:00Z' },
        { expertName: '李工', type: '评分', title: '技术分疑问', content: '核对得分点', status: 'open', response: null, createdAt: '2026-11-01T01:00:00Z', resolvedBy: null, resolvedAt: null },
        { expertName: '赵工', type: '其他', title: '程序复核', content: '申请复核', status: 'rejected', response: '不符合条件', createdAt: '2026-11-01T02:00:00Z', resolvedBy: '主持人甲', resolvedAt: '2026-11-02T01:00:00Z' },
      ],
      clarifications: [
        { supplierName: '重庆蜀通岩土工程有限公司', question: '请说明报价明细', reply: '已补充说明', createdAt: '2026-11-01T16:30:00Z' },
      ],
      motions: [
        { type: 'invalid_bid', title: '否决投标复议表决', description: null, status: 'closed', result: 'approved', votes: [{ expertName: '周祥志', vote: 'approve', reason: '证据不足' }, { expertName: '张工', vote: 'reject', reason: null }, { expertName: '陈工', vote: 'abstain', reason: null }] },
        { type: 'dispute_resolution', title: '异议处理表决事项', description: '集体讨论', status: 'voting', result: null, votes: [] },
        { type: 'other', title: '其他表决事项', description: null, status: 'closed', result: 'tie_deadlock', votes: [] },
      ],
    } as any;
    const text = textOf(svc.buildChildren(snap));
    // 附页法定标题
    expect(text).toContain('附：异议答复记录、澄清纪要、评标委员会表决结论');
    expect(text).toContain('异议答复记录');
    expect(text).toContain('评标委员会表决结论');
    // N15：表决类型/状态/结果/投票全中文 + 逐票理由
    expect(text).toContain('[否决投标表决/已结束/通过] 否决投标复议表决');
    expect(text).toContain('周祥志：赞成（证据不足），张工：反对，陈工：弃权');
    expect(text).toContain('[异议处理表决/表决中/未决] 异议处理表决事项');
    expect(text).toContain('[其他事项表决/已结束/平票未决] 其他表决事项');
    // N17：异议状态中文化 + 答复人/北京时间
    expect(text).toContain('[已采纳] 王工：评分口径异议');
    expect(text).toContain('异议答复：采纳，商务分按复核后分数重算（主持人甲 · 2026-11-02 08:00:00）');
    expect(text).toContain('[待答复] 李工：技术分疑问');
    expect(text).toContain('[已驳回] 赵工：程序复核');
    // 澄清纪要跨日转北京时间（2026-11-01T16:30:00Z → 2026-11-02 00:30:00）
    expect(text).toContain('2026-11-02 00:30:00 重庆蜀通岩土工程有限公司 问：请说明报价明细');
    // 英文枚举不直出纸面
    for (const rawEnum of ['invalid_bid', 'dispute_resolution', 'tie_deadlock', '=approve', '[resolved]', '[open]', '[rejected]']) {
      expect(text).not.toContain(rawEnum);
    }
    // N17：开标记录表「开标异议」列
    expect(text).toContain('开标异议');
    expect(text).toContain('异议处置中：唱标金额与密封报价不符');
    expect(text).toContain('—'); // 无异议家占位
  });

  it('QP-07：四、符合要求的投标一览表只列未被否决的投标人；被否决家列于第五节并在第七节带否决标注', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      bids: [
        { supplierName: '合格甲公司', amount: '（见开标记录）', period: '（见开标记录）', submittedAt: '2026-08-11T08:50:00.000Z' },
        { supplierName: '否决乙公司', amount: '（见开标记录）', period: '（见开标记录）', submittedAt: '2026-08-11T08:51:00.000Z' },
        { supplierName: '超限价丙公司', amount: '（见开标记录）', period: '（见开标记录）', submittedAt: '2026-08-11T08:52:00.000Z' },
      ],
      invalidBids: [{ supplierName: '否决乙公司', reason: '资格审查不通过' }],
      results: [
        { supplierName: '合格甲公司', totalScore: 88.5, averageScore: 88.5, rank: 1, recommended: true, disqualified: false, disqualifiedReason: null, bidPrice: 4800000 },
        { supplierName: '超限价丙公司', totalScore: 0, averageScore: 0, rank: 2, recommended: false, disqualified: true, disqualifiedReason: '最终报价超过最高限价，依据招标文件规定予以废标', bidPrice: 6000000 },
      ],
    };
    const text = textOf(svc.buildChildren(snap));
    const sec4Start = text.indexOf('四、符合要求的投标一览表');
    const sec5Start = text.indexOf('五、否决投标的情况说明');
    const sec6Start = text.indexOf('六、评标标准、评标方法一览表');
    const sec7Start = text.indexOf('七、经评审的价格或评分比较一览表');
    const sec8Start = text.indexOf('八、经评审的投标人排序');
    const sec4Text = text.slice(sec4Start, sec5Start);
    const sec5Text = text.slice(sec5Start, sec6Start);
    const sec7Text = text.slice(sec7Start, sec8Start);
    // 第四节：被否决家不列
    expect(sec4Text).toContain('合格甲公司');
    expect(sec4Text).not.toContain('否决乙公司');
    expect(sec4Text).not.toContain('超限价丙公司');
    // 第五节：否决记录家照列；超限价家即使上游快照未并入（invalidBids 无此行），渲染层也按结果行兜底列出并带原因
    expect(sec5Text).toContain('投标人否决原因');
    expect(sec5Text).toContain('否决乙公司资格审查不通过');
    expect(sec5Text).toContain('超限价丙公司最终报价超过最高限价，依据招标文件规定予以否决投标');
    expect(sec5Text).not.toContain('予以废标');
    // 第七节：超限价家照常出现在排序全貌里，但带否决标注；合格家该列为 —
    expect(sec7Text).toContain('排名投标人总分平均分投标报价推荐否决投标');
    expect(sec7Text).toContain('1合格甲公司88.588.5¥4800000推荐中标候选人—');
    expect(sec7Text).toContain('2超限价丙公司00¥6000000—是');
  });

  it('第五节出字换法定词：系统自产说法逐条对应，其余来源里的「废标」同样换词，事实内容不改写', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      invalidBids: [
        { supplierName: '异议否决甲公司', reason: '异议裁决废标：采纳，资质证书不符合招标文件要求' },
        { supplierName: '手填否决乙公司', reason: '报价函未按格式签署，按废标处理' },
        { supplierName: '复核否决丙公司', reason: '经评标委员会表决，响应性审查不通过（不通过 3/5 票），依据招标文件规定予以废标' },
      ],
    };
    const text = textOf(svc.buildChildren(snap));
    expect(text).toContain('异议否决甲公司经异议处理否决投标：采纳，资质证书不符合招标文件要求');
    expect(text).toContain('手填否决乙公司报价函未按格式签署，作否决投标处理');
    expect(text).toContain('复核否决丙公司经评标委员会表决，响应性审查不通过（不通过 3/5 票），依据招标文件规定予以否决投标');
    // 第五节原因列不再出现平台内部词
    const sec5Text = text.slice(text.indexOf('五、否决投标的情况说明'), text.indexOf('六、评标标准、评标方法一览表'));
    expect(sec5Text).not.toContain('废标');
    expect(sec5Text).not.toContain('裁决');
  });

  it('终审修复：第五节按投标人归并——快照里同一家的多条记录只有一行、原因以「；」拼接；结果行无原因时沿用记录原因，记录原因全空时用结果行原因补上', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      invalidBids: [
        { supplierName: '甲公司', reason: '主持人标记：资质证书过期' },
        { supplierName: '甲公司', reason: '通过性审查不通过票过半（2/3）' },
        // 同文重复（两个通过性项票数一样）不重复出
        { supplierName: '甲公司', reason: '通过性审查不通过票过半（2/3）' },
        { supplierName: '乙公司', reason: null },
        { supplierName: '丙公司', reason: '异议否决：报价与开标记录不一致' },
      ],
      results: [
        { supplierName: '合格公司', totalScore: 88.5, averageScore: 88.5, rank: 1, recommended: true, disqualified: false, disqualifiedReason: null, bidPrice: 4800000 },
        // 甲公司在结果行里另有一句落列原因——快照记录已有原因时不叠加
        { supplierName: '甲公司', totalScore: 0, averageScore: 0, rank: 2, recommended: false, disqualified: true, disqualifiedReason: '经评标委员会表决，资格审查不通过（不通过 2/3 票）', bidPrice: 5000000 },
        // 乙公司记录原因为空、结果行有原因——用结果行的补上
        { supplierName: '乙公司', totalScore: 0, averageScore: 0, rank: 3, recommended: false, disqualified: true, disqualifiedReason: '最终报价超过最高限价，依据招标文件规定予以否决投标', bidPrice: 6000000 },
        // 丁公司只在结果行且没有原因——没有记录可回退，仍为 —
        { supplierName: '丁公司', totalScore: 0, averageScore: 0, rank: 4, recommended: false, disqualified: true, disqualifiedReason: null, bidPrice: 7000000 },
      ],
    };
    const text = textOf(svc.buildChildren(snap));
    const sec5Text = text.slice(text.indexOf('五、否决投标的情况说明'), text.indexOf('六、评标标准、评标方法一览表'));
    expect(sec5Text).toContain('投标人否决原因');
    expect(sec5Text).toContain('甲公司主持人标记：资质证书过期；通过性审查不通过票过半（2/3）');
    expect(sec5Text).toContain('乙公司最终报价超过最高限价，依据招标文件规定予以否决投标');
    expect(sec5Text).toContain('丙公司异议否决：报价与开标记录不一致');
    expect(sec5Text).toContain('丁公司—');
    // 一家只有一行；结果行的落列原因不叠加到已有原因之后
    expect(sec5Text.split('甲公司').length - 1).toBe(1);
    expect(sec5Text).not.toContain('经评标委员会表决，资格审查不通过');
    // 家序按首次出现：快照记录里的甲、乙、丙在前，只在结果行的丁在后
    expect(sec5Text.indexOf('甲公司')).toBeLessThan(sec5Text.indexOf('乙公司'));
    expect(sec5Text.indexOf('丙公司')).toBeLessThan(sec5Text.indexOf('丁公司'));
  });

  it('第八节：附注（八）留空时写明「签订合同前要处理的事宜：无」；主持人填了附注则以附注呈现、不再另写「无」', () => {
    const withoutNote = textOf(svc.buildChildren(baseSnapshot));
    expect(withoutNote).toContain('第 1 名：重庆蜀通岩土工程有限公司（总分 88.5）签订合同前要处理的事宜：无。');
    const withNote = textOf(svc.buildChildren({
      ...baseSnapshot,
      reportNotes: [{ section: '八', content: '中标人须在签订合同前提交履约保证金。' }],
    }));
    expect(withNote).toContain('附注：中标人须在签订合同前提交履约保证金。');
    expect(withNote).not.toContain('签订合同前要处理的事宜：无。');
  });

  it('F5 递延收口：开标异议列覆盖终态——答复后仍显示事由与异议答复说明（不再回落 —）', () => {
    const snap = {
      ...baseSnapshot,
      openingRecords: [
        ...baseSnapshot.openingRecords,
        { supplierName: '丙公司', amount: '460', period: '90日历天', qualityTarget: '合格', bondStatus: '已缴纳', confirmStatus: '异议已处理-确认', objectionReason: '唱标金额与密封报价不符', handleResult: '以录入值为准' },
        { supplierName: '丁公司', amount: '450', period: '90日历天', qualityTarget: '合格', bondStatus: '已缴纳', confirmStatus: '异议已处理-退回', objectionReason: '工期口径异议', handleResult: '退回供应商补充' },
      ],
    } as any;
    const text = textOf(svc.buildChildren(snap));
    expect(text).toContain('曾有异议（异议已处理-确认）：唱标金额与密封报价不符');
    expect(text).toContain('· 异议答复：以录入值为准');
    expect(text).not.toContain('· 裁决：');
    expect(text).toContain('曾有异议（异议已处理-退回）：工期口径异议');
  });

  it('generateDocument 输出 docx（PK zip 头，长度合理）', async () => {
    const buf = await svc.generateDocument(baseSnapshot);
    expect(buf.length).toBeGreaterThan(1000);
    expect(buf.subarray(0, 2).toString('ascii')).toBe('PK');
  });

  /* ── 2026-09-18 身份核验 §4.5：留痕行增强 + 核验记录表 ── */
  it('身份核验留痕行：at 有值时披露 时间·留档照·遮挡检测（纸面证据自含）', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      expertSheets: [{
        ...baseSnapshot.expertSheets[0],
        trace: {
          ...baseSnapshot.expertSheets[0].trace,
          identityVerified: {
            ip: '10.0.0.8',
            meta: { timestamp: '2026-09-18T09:12:00.000Z', method: 'self_password_photo', occlusion: 'passed', photoAssetId: 'fa-1' },
            at: '2026-09-18T09:12:00.000Z',
          },
        },
      }],
    };
    const text = textOf(svc.buildChildren(snap));
    expect(text).toContain('身份核验/签到：2026-09-18 17:12:00 · 留档照 ✓ · 遮挡检测通过（IP 10.0.0.8）');
  });

  it('核验记录表：标题与全专家行（方式/检测/留档照/北京时间/IP）', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      committee: [{
        ...baseSnapshot.committee[0],
        signInMeta: { timestamp: '2026-09-18T09:12:00.000Z', method: 'self_password_photo', occlusion: 'passed', photoAssetId: 'fa-1' },
      }],
    };
    const text = textOf(svc.buildChildren(snap));
    expect(text).toContain('评标专家身份核验记录表');
    expect(text).toContain('身份证号登录 + 留档照');
    expect(text).toContain('有（存档）');
    expect(text).toContain('2026-09-18 17:12:00');
    expect(text).toContain('检测非识别，不进行人脸比对');
    expect(text).toContain('留档照原图由系统存档');
    expect(text).not.toContain('FileAsset');
  });

  it('核验记录表：旧数据（无 meta 时间戳）渲染 未记录/—，不误标应急', () => {
    const text = textOf(svc.buildChildren(baseSnapshot));
    expect(text).toContain('评标专家身份核验记录表');
    expect(text).toContain('未记录');
  });

  it('R9 手动确认：核验记录表方式列含理由、留档照列「无（主持人确认）」；留痕行渲染主持人现场确认', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      committee: [{
        ...baseSnapshot.committee[0],
        signInMeta: { timestamp: '2026-09-20T10:00:00.000Z', method: 'manual_confirm', reason: '摄像头故障', confirmedByName: '陈源远' },
      }],
      expertSheets: [{
        ...baseSnapshot.expertSheets[0],
        trace: {
          ...baseSnapshot.expertSheets[0].trace,
          identityVerified: {
            ip: null,
            meta: { timestamp: '2026-09-20T10:00:00.000Z', method: 'manual_confirm', reason: '摄像头故障' },
            at: '2026-09-20T10:00:00.000Z',
          },
        },
      }],
    };
    const text = textOf(svc.buildChildren(snap));
    expect(text).toContain('主持人现场确认（摄像头故障）');
    expect(text).toContain('无（主持人确认）');
    expect(text).toContain('无留档照（主持人现场确认）');
  });

  it('R5 核验事件：异常/替换留痕随核验记录表附注披露', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      verifyEvents: [
        { time: '2026-09-20T10:05:00.000Z', action: '核验异常', target: '刘苡池', result: '人证不符（登记人：陈源远）' },
        { time: '2026-09-20T10:08:00.000Z', action: '身份核验降级', target: '刘苡池', result: '主持人手动确认签到（理由：摄像头故障；确认人：陈源远）' },
      ],
    };
    const text = textOf(svc.buildChildren(snap));
    expect(text).toContain('核验事件（异常/转人工核验/替换留痕）');
    expect(text).toContain('2026-09-20 18:05:00 · 核验异常 · 刘苡池 · 人证不符（登记人：陈源远）');
    expect(text).toContain('2026-09-20 18:08:00 · 身份核验降级 · 刘苡池');
  });

  /* ── A-151（P1 波4）：报告章节附注渲染 ── */
  it('A-151：一~九节附注以「附注：」段插入节末；十节正文续写（首句保留+用户句+生效句接续）', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      reportNotes: [
        { section: '一', content: '基本情况补充说明。' },
        { section: '九', content: '澄清纪要另有书面记录。' },
        { section: '十', content: '评标过程合规。' },
      ],
    };
    const children = svc.buildChildren(snap);
    const text = textOf(children);
    // 一~九节：附注段紧随节内容（此处仅验证存在与内容，位置由段落顺序保证）
    expect(text).toContain('附注：基本情况补充说明。');
    expect(text).toContain('附注：澄清纪要另有书面记录。');
    // 十节：三段拼接全串逐字节全等（含 评标委员会负责人末签 + 北京时间尾部）
    expect(sectionTenPara(children)).toBe(
      '本报告由系统根据评标过程数据自动生成；评标过程合规。全体评标委员会成员在本报告签字页签字后生效。评标委员会负责人末签：2026-08-12 12:00:00',
    );
    // 十节不走「附注：」段（正文续写语义）
    expect(text).not.toContain('附注：评标过程合规。');
    // 附注插在对应节末而非报告末尾：一节附注须出现在二节标题之前
    expect(text.indexOf('附注：基本情况补充说明。')).toBeLessThan(text.indexOf('评标委员会成员名单'));
  });

  it('A-151：无附注时十节与硬编码全句逐字节相同（含 评标委员会负责人末签 + 北京时间尾部）', () => {
    const children = svc.buildChildren(baseSnapshot);
    expect(sectionTenPara(children)).toBe(
      '本报告由系统根据评标过程数据自动生成；全体评标委员会成员在本报告签字页签字后生效。评标委员会负责人末签：2026-08-12 12:00:00',
    );
    expect(textOf(children)).not.toContain('附注：');
  });

  /* ── 2026-10-19 none 直接采购 §4.6：个人评分确认表 →「直接采购·不评分」页 ── */
  it('none sheet：渲染「直接采购·不评分」占位，不渲染空评分表/得分点裁定表；核对留痕与签认照常', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      expertSheets: [{
        ...baseSnapshot.expertSheets[0],
        noneEvaluation: true,
        rows: [],          // none 项目 0 条 BidScoreRecord
        pointDecisions: [],
      }],
    };
    const text = textOf(svc.buildChildren(snap));
    expect(text).toContain('直接采购·不评分');
    // 不渲染空表格：评分表表头串/得分点裁定表头串不出现（六节「得分点」列不在两串口径内，不误伤）
    expect(text).not.toContain('投标人评分项类别得分通过备注');
    expect(text).not.toContain('得分点投标人裁定得分');
    // 核对时间戳与签认照常（spec §4.6：核对签章照常，北京时间格式）
    expect(text).toContain('评分核对：2026-08-12 10:30:00');
    expect(text).toContain('本人确认：本项目为直接采购、不评分');
  });

  it('非 none sheet：评分表/得分点裁定表照常渲染（回归）', () => {
    const text = textOf(svc.buildChildren(baseSnapshot));
    expect(text).toContain('投标人评分项类别得分通过备注');
    expect(text).toContain('得分点投标人裁定得分');
    expect(text).toContain('商务要点1');
    expect(text).toContain('本人确认：以上分数、得分点裁定及在线操作留痕均为本人亲为');
  });

  /* ── 2026-10-19 fix轮1 none §4.6：主报告六/八节——expertSheets 保持非 none 以隔离主报告段 ── */
  it('主报告 none：六节「直接采购·不评分」占位不渲染裸表头；八节推荐行不回显「总分 0」；七节结果表保留', () => {
    const snap: SignPacketSnapshot = {
      ...baseSnapshot,
      noneEvaluation: true,
      scoreStandard: [],  // none 项目 0 评分项（03 闸免编制）
      results: [{ supplierName: 'SCCA试点供应商', totalScore: 0, averageScore: 0, rank: 1, recommended: true, disqualified: false, bidPrice: 100000000 }],
    };
    const text = textOf(svc.buildChildren(snap));
    // 六节：占位段在七节标题之前（证明位于主报告段而非个人确认表）
    expect(text.indexOf('直接采购·不评分')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('直接采购·不评分')).toBeLessThan(text.indexOf('七、经评审的价格'));
    // 不渲染零行裸表（六节表头串不出现）
    expect(text).not.toContain('类别评分项满分得分点');
    // 八节：推荐行按不评分口径，不以「总分 0」回显（0 记录聚合的 0 分是设计态非评分结果）
    expect(text).toContain('第 1 名：SCCA试点供应商（直接采购·不评分）');
    expect(text).not.toContain('（总分 0）');
    // 七节结果表保留（Task 5：none 保证 1 行结果，报价=唱标价换算元）
    expect(text).toContain('¥100000000');
  });

  it('主报告非 none：六节评分标准表/八节总分回显照常（回归锁）', () => {
    const text = textOf(svc.buildChildren(baseSnapshot));
    expect(text).toContain('类别评分项满分得分点');
    expect(text).toContain('商务要点1');
    expect(text).toContain('第 1 名：重庆蜀通岩土工程有限公司（总分 88.5）');
  });
});

/* ── 2026-11-18 遗留待办 §五.1：配对留档照回退——签字包纸面证据补 :3007 矩阵另一半。
 * 口径与矩阵同源：签到照 > 配对照 > 无照（槽位制去重，无 assetId 比较）；
 * 核验记录表「遮挡检测」列恒签到侧；配对侧检测结论内嵌留档照格（纸面无 hover 的等价物）。 ── */
describe('BidSignPacketDocxService 配对留档照回退（§五.1）', () => {
  let svc: BidSignPacketDocxService;
  beforeEach(() => { svc = new BidSignPacketDocxService(); });

  const PAIRING = { transferPhotoAssetId: 'fa-pair-1', transferPhotoAt: '2026-11-18T09:32:00.000Z', transferPhotoOcclusion: 'passed' };

  /** 覆盖 committee[0]（核验记录表面）——expertSheets 保持 baseSnapshot（留痕行走独立用例） */
  const snapCommittee = (over: Record<string, unknown>): SignPacketSnapshot => ({
    ...baseSnapshot,
    committee: [{ ...baseSnapshot.committee[0], ...over } as SignPacketSnapshot['committee'][number]],
  });
  /** 覆盖 expertSheets[0].trace.identityVerified（个人表留痕行面） */
  const snapTrace = (identityVerified: Record<string, unknown>): SignPacketSnapshot => ({
    ...baseSnapshot,
    expertSheets: [{
      ...baseSnapshot.expertSheets[0],
      trace: { ...baseSnapshot.expertSheets[0].trace, identityVerified: { ...baseSnapshot.expertSheets[0].trace.identityVerified, ...identityVerified } },
    } as SignPacketSnapshot['expertSheets'][number]],
  });

  it('核验记录表：签到无照、配对照在场 → 「有（配对补拍 北京时间 · 检测通过）」+ 脚注披露（不含内部枚举）', () => {
    const text = textOf(svc.buildChildren(snapCommittee({
      signedIn: true,
      signInMeta: { method: 'id_card', timestamp: '2026-11-18T08:00:00.000Z' }, // 已签到无照
      ...PAIRING,
    })));
    expect(text).toContain('有（配对补拍 11-18 17:32 · 检测通过）');
    expect(text).toContain('「配对补拍」留档照为专家平板配对时拍摄，与签到留档照按同一规则存档。');
    expect(text).not.toContain('expert_signin_photo');
  });

  it('核验记录表：签到照+配对照并存 → 单格合并「有（签到+配对补拍）」；配对侧检测不进遮挡检测列', () => {
    const text = textOf(svc.buildChildren(snapCommittee({
      signedIn: true,
      signInMeta: { method: 'id_card', timestamp: '2026-11-18T08:00:00.000Z', photoAssetId: 'fa-sign-1', occlusion: 'passed' },
      ...PAIRING, transferPhotoOcclusion: 'unchecked', // 配对侧 unchecked——若泄漏则出现「未运行」
    })));
    expect(text).toContain('有（签到+配对补拍）');
    expect(text).not.toContain('有（配对补拍 '); // 回退形态与并存形态互斥
    expect(text).not.toContain('未运行'); // 配对侧遮挡恒不进检测列/任何格
  });

  it('核验记录表：无配对照数据（旧快照/未配对）→ 渲染与现状一致（回归锁）', () => {
    const text = textOf(svc.buildChildren(snapCommittee({
      signedIn: true,
      signInMeta: { method: 'id_card', timestamp: '2026-11-18T08:00:00.000Z', photoAssetId: 'fa-sign-1', occlusion: 'passed' },
      transferPhotoAssetId: null, transferPhotoAt: null, transferPhotoOcclusion: null,
    })));
    expect(text).toContain('有（存档）');
    expect(text).not.toContain('配对补拍'); // 脚注也为条件渲染——无配对数据时整份包零「配对补拍」字样
  });

  it('留痕行：签到无照 → 「配对补拍留档照 ✓（北京时间）」+ 遮挡取配对侧（同照片同源）', () => {
    const text = textOf(svc.buildChildren(snapTrace({
      at: '2026-11-18T08:00:00.000Z',
      meta: { method: 'id_card', timestamp: '2026-11-18T08:00:00.000Z' },
      pairingPhoto: { assetId: 'fa-pair-1', at: '2026-11-18T09:32:00.000Z', occlusion: 'passed' },
    })));
    expect(text).toContain('配对补拍留档照 ✓（11-18 17:32） · 遮挡检测通过');
  });

  it('留痕行：签到照在场 → 签到侧优先（pairingPhoto 在场不改变该行）', () => {
    const text = textOf(svc.buildChildren(snapTrace({
      at: '2026-11-18T08:00:00.000Z',
      meta: { method: 'id_card', timestamp: '2026-11-18T08:00:00.000Z', photoAssetId: 'fa-sign-1', occlusion: 'unchecked' },
      pairingPhoto: { assetId: 'fa-pair-1', at: '2026-11-18T09:32:00.000Z', occlusion: 'passed' },
    })));
    expect(text).toContain('留档照 ✓ · 遮挡检测未运行'); // 签到侧 unchecked 优先于配对侧 passed
    expect(text).not.toContain('配对补拍留档照');
  });

  it('留痕行：off 态应急签到（无照无配对，signInMeta 自带检测结论）→ 遮挡披露不回归（评审追修）', () => {
    // 真实可达形态：signin-camera 应急按钮 onSignIn(null,'unchecked') 无照上送 →
    // expert.service 无条件落 signInMeta.occlusion——旧版该行披露「遮挡检测未运行」，不能因配对回退被吞
    const text = textOf(svc.buildChildren(snapTrace({
      at: '2026-11-18T08:00:00.000Z',
      meta: { method: 'off_mode', timestamp: '2026-11-18T08:00:00.000Z', occlusion: 'unchecked' },
    })));
    expect(text).toContain('无留档照（应急） · 遮挡检测未运行');
  });
});
