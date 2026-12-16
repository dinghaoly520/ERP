// apps/api/src/ai-bid-analysis/utils/text-similarity.spec.ts
import {
  buildDocumentSimilarityProfile,
  calculateComprehensiveSimilarity,
  calculateComprehensiveSimilarityAboveThreshold,
  calculateCosineSimilarity,
  calculateLCSSimilarity,
  calculateLCSSimilarityAtLeast,
  calculateProfileCosine,
  calculateProfileJaccard,
  calculateProfileLcsUpperBound,
  calculateTextSimilarity,
} from './text-similarity';

/** 确定性 PRNG（LCG），确保属性测试每次运行可复现 */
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

const ZH_ALPHABET =
  '水利工程施工方案项目投标单位技术规范质量安全进度计划材料设备验收标准报价清单合同条款资质业绩管理体系人员配置现场踏勘环境保护文明施工';

function randomChinese(rng: () => number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += ZH_ALPHABET[Math.floor(rng() * ZH_ALPHABET.length)];
  }
  return out;
}

function mutateText(rng: () => number, base: string, editRate: number): string {
  const chars = [...base];
  const out: string[] = [];
  for (const ch of chars) {
    const r = rng();
    if (r < editRate / 3) {
      // delete
      continue;
    } else if (r < (editRate * 2) / 3) {
      // substitute
      out.push(ZH_ALPHABET[Math.floor(rng() * ZH_ALPHABET.length)]);
    } else if (r < editRate) {
      // insert + keep
      out.push(ZH_ALPHABET[Math.floor(rng() * ZH_ALPHABET.length)], ch);
    } else {
      out.push(ch);
    }
  }
  return out.join('');
}

describe('text-similarity 预计算与无损剪枝带状异步 LCS', () => {
  it('预计算 profile 的 Jaccard / Cosine 与原函数逐位一致', () => {
    const a = '四川省水利发展集团  施工组织设计\n第一章 工程概况与质量目标';
    const b = '四川省水利发展集团 施工组织方案 第二章 工程概况与安全目标';
    const pa = buildDocumentSimilarityProfile(a);
    const pb = buildDocumentSimilarityProfile(b);

    expect(calculateProfileJaccard(pa, pb)).toBeCloseTo(calculateTextSimilarity(a, b, 3), 12);
    expect(calculateProfileCosine(pa, pb)).toBeCloseTo(calculateCosineSimilarity(a, b), 12);
    expect(calculateProfileLcsUpperBound(pa, pb)).toBeGreaterThanOrEqual(calculateLCSSimilarity(a, b) - 1e-12);
  });

  it('200 组差分属性测试：与全矩阵 calculateComprehensiveSimilarity 对 overall > 0.7 判定 100% 一致且分值逐位相等', async () => {
    const rng = mulberry32(20261214);
    let aboveCount = 0;
    let belowCount = 0;

    for (let k = 0; k < 200; k++) {
      const len = 40 + Math.floor(rng() * 140);
      const t1 = randomChinese(rng, len);
      let t2: string;
      const mode = k % 5;
      if (mode === 0) {
        // 完全相同
        t2 = t1;
      } else if (mode === 1) {
        // 轻度改写（高相似）
        t2 = mutateText(rng, t1, 0.08 + rng() * 0.15);
      } else if (mode === 2) {
        // 中度改写（0.70 临界带）
        t2 = mutateText(rng, t1, 0.25 + rng() * 0.3);
      } else if (mode === 3) {
        // 前后缀相同 + 中段完全不同 + 不等长
        const edge = Math.floor(len * 0.25);
        t2 = t1.slice(0, edge) + randomChinese(rng, Math.floor(len * (0.3 + rng() * 0.7))) + t1.slice(len - edge);
      } else {
        // 完全无关不等长
        t2 = randomChinese(rng, 30 + Math.floor(rng() * 160));
      }

      const ref = calculateComprehensiveSimilarity(t1, t2);
      const fast = await calculateComprehensiveSimilarityAboveThreshold(
        buildDocumentSimilarityProfile(t1),
        buildDocumentSimilarityProfile(t2),
        0.7,
      );

      if (ref.overall > 0.7) {
        aboveCount += 1;
        expect(fast).not.toBeNull();
        expect(fast!.overall).toBeCloseTo(ref.overall, 12);
        expect(fast!.lcs).toBeCloseTo(ref.lcs, 12);
        expect(fast!.jaccard).toBeCloseTo(ref.jaccard, 12);
        expect(fast!.cosine).toBeCloseTo(ref.cosine, 12);
      } else {
        belowCount += 1;
        expect(fast).toBeNull();
      }
    }

    // 确认测试分布同时覆盖了过阈值与未过阈值两类样本
    expect(aboveCount).toBeGreaterThan(40);
    expect(belowCount).toBeGreaterThan(40);
  });

  it('I-1：包含非 BMP 增补平面字符（代理对，如 CJK Ext-B）时上界按 UTF-16 码元计，不产生漏报', async () => {
    // 构造 300 个各异的 CJK Ext-B 字符（每个占 2 个 UTF-16 码元，且共用高代理 0xD840）
    const sharedCore = Array.from({ length: 300 }, (_, i) => String.fromCodePoint(0x20000 + i)).join('');
    const padA = Array.from({ length: 60 }, (_, i) => String.fromCodePoint(0x20400 + i)).join('');
    const padB = Array.from({ length: 60 }, (_, i) => String.fromCodePoint(0x20500 + i)).join('');
    const t1 = sharedCore + padA;
    const t2 = sharedCore + padB;

    const ref = calculateComprehensiveSimilarity(t1, t2);
    expect(ref.overall).toBeGreaterThan(0.7);

    const pa = buildDocumentSimilarityProfile(t1);
    const pb = buildDocumentSimilarityProfile(t2);
    expect(calculateProfileLcsUpperBound(pa, pb)).toBeGreaterThanOrEqual(ref.lcs - 1e-12);

    const fast = await calculateComprehensiveSimilarityAboveThreshold(pa, pb, 0.7);
    expect(fast).not.toBeNull();
    expect(fast!.overall).toBeCloseTo(ref.overall, 12);
    expect(fast!.lcs).toBeCloseTo(ref.lcs, 12);
  });

  it('带状异步 LCS 在大文本计算期间周期性让出事件循环，不饿死定时器', async () => {
    const rng = mulberry32(99);
    const s1 = randomChinese(rng, 4000);
    const s2 = mutateText(rng, s1, 0.15);

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 1);
    try {
      const lcs = await calculateLCSSimilarityAtLeast(s1, s2, 0.5, 64);
      expect(lcs).not.toBeNull();
      expect(lcs!).toBeGreaterThan(0.7);
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }
  });
});
