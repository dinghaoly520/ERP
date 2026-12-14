// apps/api/src/ai-bid-analysis/utils/text-similarity.ts

/**
 * 生成 n-gram 序列
 * 适用于中文文档的字符级相似度计算
 */
function generateNgrams(text: string, n: number): string[] {
  const ngrams: string[] = [];
  // 清理文本：移除多余空白，保留中文字符和数字
  const cleaned = text.replace(/\s+/g, '').trim();
  for (let i = 0; i <= cleaned.length - n; i++) {
    ngrams.push(cleaned.substring(i, i + n));
  }
  return ngrams;
}

/**
 * 计算 Jaccard 相似度（基于 n-gram）
 * 适用于中文文档的相似度检测
 */
export function calculateTextSimilarity(text1: string, text2: string, n: number = 3): number {
  const ngrams1 = new Set(generateNgrams(text1, n));
  const ngrams2 = new Set(generateNgrams(text2, n));

  if (ngrams1.size === 0 || ngrams2.size === 0) return 0;

  const intersection = new Set([...ngrams1].filter(g => ngrams2.has(g)));
  const union = new Set([...ngrams1, ...ngrams2]);

  return intersection.size / union.size;
}

/**
 * 计算余弦相似度（基于字符频率）
 * 适用于检测改写或重排的文档
 */
export function calculateCosineSimilarity(text1: string, text2: string): number {
  // 统计字符频率
  const freq1 = new Map<string, number>();
  const freq2 = new Map<string, number>();

  // 清理并统计
  const clean1 = text1.replace(/\s+/g, '');
  const clean2 = text2.replace(/\s+/g, '');

  for (const char of clean1) {
    freq1.set(char, (freq1.get(char) || 0) + 1);
  }
  for (const char of clean2) {
    freq2.set(char, (freq2.get(char) || 0) + 1);
  }

  // 计算点积
  let dotProduct = 0;
  const allChars = new Set([...freq1.keys(), ...freq2.keys()]);
  for (const char of allChars) {
    dotProduct += (freq1.get(char) || 0) * (freq2.get(char) || 0);
  }

  // 计算模长
  const norm1 = Math.sqrt([...freq1.values()].reduce((a, b) => a + b * b, 0));
  const norm2 = Math.sqrt([...freq2.values()].reduce((a, b) => a + b * b, 0));

  if (norm1 === 0 || norm2 === 0) return 0;

  return dotProduct / (norm1 * norm2);
}

/**
 * 计算最长公共子序列（LCS）相似度
 * 适用于检测复制粘贴的段落
 */
export function calculateLCSSimilarity(text1: string, text2: string): number {
  const s1 = text1.replace(/\s+/g, '');
  const s2 = text2.replace(/\s+/g, '');

  const m = s1.length;
  const n = s2.length;

  if (m === 0 || n === 0) {
    return 0;
  }

  let previous = new Uint32Array(n + 1);
  let current = new Uint32Array(n + 1);

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (s1[i - 1] === s2[j - 1]) {
        current[j] = previous[j - 1] + 1;
      } else {
        current[j] = Math.max(previous[j], current[j - 1]);
      }
    }

    [previous, current] = [current, previous];
    current.fill(0);
  }

  const lcsLength = previous[n];
  return (2 * lcsLength) / (m + n); // 归一化到 0-1
}

/** 预计算的文档相似度特征（用于 20 家两两比对时将 O(N^2) 预处理降至 O(N)） */
export interface DocumentSimilarityProfile {
  cleaned: string;
  ngrams3: Set<string>;
  /** 码点频次（for...of），与 calculateCosineSimilarity 保持逐位一致 */
  charFreq: Map<string, number>;
  charNorm: number;
  /** UTF-16 码元频次（charCodeAt），与 calculateLCSSimilarity 单位一致，确保增补平面代理对上界 0 漏报 */
  codeUnitFreq: Map<number, number>;
}

export function buildDocumentSimilarityProfile(text: string): DocumentSimilarityProfile {
  const cleaned = text.replace(/\s+/g, '');
  const ngrams3 = new Set<string>();
  for (let i = 0; i <= cleaned.length - 3; i++) {
    ngrams3.add(cleaned.substring(i, i + 3));
  }
  const charFreq = new Map<string, number>();
  for (const ch of cleaned) {
    charFreq.set(ch, (charFreq.get(ch) ?? 0) + 1);
  }
  let sumSq = 0;
  for (const cnt of charFreq.values()) {
    sumSq += cnt * cnt;
  }
  const codeUnitFreq = new Map<number, number>();
  for (let i = 0; i < cleaned.length; i++) {
    const unit = cleaned.charCodeAt(i);
    codeUnitFreq.set(unit, (codeUnitFreq.get(unit) ?? 0) + 1);
  }
  return {
    cleaned,
    ngrams3,
    charFreq,
    charNorm: Math.sqrt(sumSq),
    codeUnitFreq,
  };
}

export function calculateProfileJaccard(
  a: DocumentSimilarityProfile,
  b: DocumentSimilarityProfile,
): number {
  if (a.ngrams3.size === 0 || b.ngrams3.size === 0) return 0;
  const [small, large] = a.ngrams3.size <= b.ngrams3.size ? [a.ngrams3, b.ngrams3] : [b.ngrams3, a.ngrams3];
  let intersection = 0;
  for (const gram of small) {
    if (large.has(gram)) intersection += 1;
  }
  const union = a.ngrams3.size + b.ngrams3.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function calculateProfileCosine(
  a: DocumentSimilarityProfile,
  b: DocumentSimilarityProfile,
): number {
  if (a.charNorm === 0 || b.charNorm === 0) return 0;
  const [small, large] = a.charFreq.size <= b.charFreq.size ? [a.charFreq, b.charFreq] : [b.charFreq, a.charFreq];
  let dotProduct = 0;
  for (const [ch, cnt] of small) {
    const other = large.get(ch);
    if (other !== undefined) dotProduct += cnt * other;
  }
  return dotProduct / (a.charNorm * b.charNorm);
}

/**
 * UTF-16 码元多重集交集给出的严格 LCS 上界：与 calculateLCSSimilarity / calculateLCSSimilarityAtLeast
 * 同以 UTF-16 码元为单位，任意公共子序列中每个码元的出现次数都不超过两串中的较小值，
 * 故 LCS(s1, s2) <= sum_u min(freq1[u], freq2[u])，对 BMP 与非 BMP 代理对均 100% 无损（0 漏报）。
 */
export function calculateProfileLcsUpperBound(
  a: DocumentSimilarityProfile,
  b: DocumentSimilarityProfile,
): number {
  const totalLen = a.cleaned.length + b.cleaned.length;
  if (totalLen === 0 || a.cleaned.length === 0 || b.cleaned.length === 0) return 0;
  const [small, large] =
    a.codeUnitFreq.size <= b.codeUnitFreq.size
      ? [a.codeUnitFreq, b.codeUnitFreq]
      : [b.codeUnitFreq, a.codeUnitFreq];
  let multisetOverlap = 0;
  for (const [unit, cnt] of small) {
    const other = large.get(unit);
    if (other !== undefined) multisetOverlap += cnt < other ? cnt : other;
  }
  return (2 * multisetOverlap) / totalLen;
}

/**
 * 带状精确异步 LCS：仅当真实 LCS 比率可能达到 minRatio 时计算并返回精确值，否则提前中止返回 null。
 * 数学保证：若真实 LCS >= L_min，最优路径上每一点满足 i-(m-L_min) <= j <= i+(n-L_min)，
 * 故对所有达标样本返回值与全矩阵 calculateLCSSimilarity 逐位相等；每 yieldEveryRows 行让出事件循环。
 */
export async function calculateLCSSimilarityAtLeast(
  cleaned1: string,
  cleaned2: string,
  minRatio: number,
  yieldEveryRows = 128,
): Promise<number | null> {
  if (minRatio > 1 + 1e-9) return null;
  let s1 = cleaned1;
  let s2 = cleaned2;
  if (s1.length === 0 || s2.length === 0) {
    return minRatio <= 0 ? 0 : null;
  }
  if (s1.length > s2.length) {
    [s1, s2] = [s2, s1];
  }
  const m = s1.length;
  const n = s2.length;
  const totalLen = m + n;

  // 向下多留 1 字符余量消除 IEEE-754 边界舍入误差
  const requiredLcs = minRatio <= 0 ? 0 : Math.max(0, Math.floor((minRatio * totalLen) / 2) - 1);
  if (requiredLcs > m) return null;

  // O(min(m, n)) 剥离公共前缀与公共后缀（首尾相同字符必存在于某条等长最优 LCS 中）
  let prefix = 0;
  while (prefix < m && s1.charCodeAt(prefix) === s2.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  while (suffix < m - prefix && s1.charCodeAt(m - 1 - suffix) === s2.charCodeAt(n - 1 - suffix)) {
    suffix += 1;
  }
  const edgeMatch = prefix + suffix;
  const m2 = m - edgeMatch;
  const n2 = n - edgeMatch;
  if (m2 === 0 || n2 === 0) {
    return (2 * edgeMatch) / totalLen;
  }

  const needSub = Math.max(0, requiredLcs - edgeMatch);
  if (needSub > m2) return null;

  const maxDel1 = m2 - needSub;
  const maxDel2 = n2 - needSub;
  let previous = new Uint32Array(n2 + 1);
  let current = new Uint32Array(n2 + 1);

  for (let i = 1; i <= m2; i++) {
    const jStart = i > maxDel1 ? i - maxDel1 : 1;
    const jEndRaw = i + maxDel2;
    const jEnd = jEndRaw < n2 ? jEndRaw : n2;
    const c1 = s1.charCodeAt(prefix + i - 1);

    current[jStart - 1] = 0;
    for (let j = jStart; j <= jEnd; j++) {
      if (c1 === s2.charCodeAt(prefix + j - 1)) {
        current[j] = previous[j - 1] + 1;
      } else {
        const up = previous[j];
        const left = current[j - 1];
        current[j] = up >= left ? up : left;
      }
    }
    // 清理本行右侧紧邻单元，确保下一行 jEnd 右移 1 位时 previous[nextJEnd] 恒为 0
    if (jEnd < n2) current[jEnd + 1] = 0;

    // 精确行级早停：current[jEnd] 为当前行最大值，剩余最多再匹配 m2 - i 个字符
    if (current[jEnd] + (m2 - i) < needSub) {
      return null;
    }

    const tmp = previous;
    previous = current;
    current = tmp;

    if (yieldEveryRows > 0 && i % yieldEveryRows === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  const totalLcs = edgeMatch + previous[n2];
  return (2 * totalLcs) / totalLen;
}

/**
 * 阈值精确综合相似度：先用 O(1) 多重集上界无损剪枝，仅对可能超过 threshold 的候选对运行带状异步 LCS；
 * 若最终 overall > threshold 返回与 calculateComprehensiveSimilarity 逐位一致的结果，否则返回 null。
 */
export async function calculateComprehensiveSimilarityAboveThreshold(
  a: DocumentSimilarityProfile,
  b: DocumentSimilarityProfile,
  threshold = 0.7,
): Promise<{
  jaccard: number;
  cosine: number;
  lcs: number;
  overall: number;
} | null> {
  const jaccard = calculateProfileJaccard(a, b);
  const cosine = calculateProfileCosine(a, b);
  const lcsUpper = calculateProfileLcsUpperBound(a, b);
  const maxPossible = jaccard * 0.25 + cosine * 0.25 + lcsUpper * 0.5;
  if (maxPossible <= threshold - 1e-9) {
    return null;
  }

  const minLcsRatio = Math.max(0, (threshold - jaccard * 0.25 - cosine * 0.25) / 0.5);
  const lcs = await calculateLCSSimilarityAtLeast(a.cleaned, b.cleaned, minLcsRatio);
  if (lcs === null) {
    return null;
  }

  const overall = jaccard * 0.25 + cosine * 0.25 + lcs * 0.5;
  return overall > threshold ? { jaccard, cosine, lcs, overall } : null;
}

/**
 * 综合相似度计算
 * 结合多种算法，提供更准确的相似度评估
 */
export function calculateComprehensiveSimilarity(text1: string, text2: string): {
  jaccard: number;
  cosine: number;
  lcs: number;
  overall: number;
} {
  const jaccard = calculateTextSimilarity(text1, text2, 3); // 3-gram Jaccard
  const cosine = calculateCosineSimilarity(text1, text2);
  const lcs = calculateLCSSimilarity(text1, text2);

  // 加权综合（LCS 权重最高，因为最能反映直接复制）
  const overall = jaccard * 0.25 + cosine * 0.25 + lcs * 0.5;

  return { jaccard, cosine, lcs, overall };
}

/**
 * 查找相似段落
 * 使用滑动窗口查找文档中的相似片段
 */
export function findSimilarSegments(
  text1: string,
  text2: string,
  minLen = 50,
  similarityThreshold = 0.8,
): string[] {
  const segments: string[] = [];

  // 按句子分割（支持中英文标点）
  const sentences1 = text1.split(/[。！？.!?\n]+/).filter(s => s.trim().length >= minLen);
  const sentences2 = text2.split(/[。！？.!?\n]+/).filter(s => s.trim().length >= minLen);

  for (const s1 of sentences1) {
    for (const s2 of sentences2) {
      const similarity = calculateComprehensiveSimilarity(s1, s2);
      if (similarity.overall > similarityThreshold) {
        segments.push(s1.trim());
        break; // 避免重复添加
      }
    }
  }

  return segments;
}

