// apps/api/src/ai-bid-analysis/services/fraud-detector.service.spec.ts
import { FraudDetectorService } from './fraud-detector.service';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 构造贴近真实标书的 20,000 字中文长文档（每家各自独立词汇段落分布） */
function makeBidText(seed: number, length: number): string {
  const rng = mulberry32(seed);
  // 200 个各异汉字词汇，使不同单位间字频分布贴近真实中文技术标（余弦偏高但 3-gram 低）
  const pool =
    '四川省水利发展集团有限公司水库枢纽引水隧洞渠道泵站堤防闸门混凝土浇筑钢筋绑扎模板支护灌浆防渗监测仪器自动化控制系统' +
    '施工组织设计总体部署进度计划资源配置机械设备投入劳动力安排质量保证体系安全生产文明施工环境保护水土保持应急预案' +
    '投标人资格审查营业执照安全生产许可证建筑业企业资质项目经理建造师技术负责人业绩证明合同协议验收报告财务审计报表' +
    '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥东西南北中上下左右前后内外高低大小长短宽窄厚薄轻重快慢新旧好坏真假';
  const sentences: string[] = [];
  let total = 0;
  while (total < length) {
    // 选每家偏移后的子片段再组句，模拟真实标书不同表述
    let s = `第${sentences.length + 1}节`;
    for (let i = 0; i < 28; i++) {
      s += pool[Math.floor(rng() * pool.length)];
    }
    s += '。';
    sentences.push(s);
    total += s.length;
  }
  return sentences.join('').slice(0, length);
}

// 耗时时限分两档：这一组在开发机上三五秒跑完，CI 的共享 runner 慢好几倍——同一份代码实测 14 秒上下（2026-12-14）、
// 17–18 秒（2026-12-15，连续两轮），15 秒在 CI 上贴着线，机器稍慢就红。CI 上放到 60 秒，本机仍是 15 秒。
// 这条时限拦的是退回旧的同步写法（开发机上就要 86–108 秒），两档都离它很远。
const ELAPSED_BUDGET_MS = process.env.CI ? 60_000 : 15_000;

describe('FraudDetectorService — 文档相似度串通检测', () => {
  let service: FraudDetectorService;

  beforeEach(() => {
    service = new FraudDetectorService();
  });

  it('高相似度复制标书检出 DOCUMENT_SIMILARITY_HIGH，不相似标书不误报', async () => {
    const base = makeBidText(101, 2000);
    const copied = base.slice(0, 1960) + '附录说明完结补充内容';
    const distinct = makeBidText(202, 2000);

    const res = await service.detect([
      { id: 'b1', name: '甲公司', keyInfo: null, text: base },
      { id: 'b2', name: '乙公司', keyInfo: null, text: copied },
      { id: 'b3', name: '丙公司', keyInfo: null, text: distinct },
    ]);

    const simIndicators = res.indicators.filter((i) => i.type === 'document_similarity');
    expect(simIndicators).toHaveLength(1);
    expect(simIndicators[0].ruleCode).toBe('DOCUMENT_SIMILARITY_HIGH');
    expect(simIndicators[0].involvedBidders.map((b) => b.id)).toEqual(['b1', 'b2']);
    expect(simIndicators[0].evidence).toContain('LCS相似度:');
  });

  it('20 家 × 20,000 字长标书：准确命中围标对、不阻塞事件循环且秒级完成', async () => {
    const bidders = Array.from({ length: 19 }, (_, idx) => ({
      id: `b-${idx + 1}`,
      name: `单位${idx + 1}`,
      keyInfo: null,
      text: makeBidText(1000 + idx * 37, 20_000),
    }));
    // 第 20 家复制第 1 家并只做微小改动（模拟围标）
    const colluderText =
      bidders[0].text.slice(0, 9500) + '本公司独立编制声明' + bidders[0].text.slice(9520);
    bidders.push({
      id: 'b-20',
      name: '单位20',
      keyInfo: null,
      text: colluderText,
    });

    let maxLagMs = 0;
    let lastTick = Date.now();
    let ticks = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      const lag = now - lastTick;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
      ticks += 1;
    }, 20);

    const start = Date.now();
    let res;
    try {
      res = await service.detect(bidders);
    } finally {
      clearInterval(timer);
    }
    const elapsedMs = Date.now() - start;

    const simIndicators = res.indicators.filter((i) => i.type === 'document_similarity');
    expect(simIndicators).toHaveLength(1);
    expect(simIndicators[0].involvedBidders.map((b) => b.id)).toEqual(['b-1', 'b-20']);
    // 此前 190 对同步 LCS 耗时 86–108s 且事件循环完全卡死（ticks=0）；优化后应快速完成且不冻结事件循环
    expect(elapsedMs).toBeLessThan(ELAPSED_BUDGET_MS);
    if (elapsedMs > 80) {
      expect(ticks).toBeGreaterThan(0);
      expect(maxLagMs).toBeLessThan(1000);
    }
    // 用例超时比时限宽出一半：慢过时限时要红在上一行那句看得懂的断言上，不是「超时」
  }, ELAPSED_BUDGET_MS * 1.5);
});
