// apps/api/src/ai-bid-analysis/utils/tender-chunks.ts
// 招标文件分块打包器（纯函数）：把逐页文本打包成一个个「块」，每块同时受页数与字符数两个上限约束，
// 相邻块之间重叠几页，让跨页断开的句子在后一块里是完整的。
// 与实模回归用的验证工具（~/桌面/ai-llm-probe-20261130/run7-validate.js 的 planTenderChunks）
// 是同一套几何——量到的召回就是这里打包后的召回。取值是方案定的，不要自行微调。
import { TenderPage } from '../types';

/** 每块最多页数 */
export const CHUNK_PAGES = 80;
/** 每块最多字符数（只计页文本，不计页码标记与拼接用的换行） */
export const CHUNK_MAX_CHARS = 48_000;
/** 相邻块重叠的页数（页边界常把一句话切成两半） */
export const CHUNK_OVERLAP_PAGES = 3;
/** 分块提取的并发数 */
export const CHUNK_CONCURRENCY = 4;

export interface TenderChunk {
  /** 序号，从 0 起 */
  index: number;
  /** 起止页码（含） */
  from: number;
  to: number;
  pages: TenderPage[];
  /** 开头重复了前一块末尾的页数（首块与伪页切片为 0） */
  overlap: number;
  /** 超长单页切片时：第 i 部分，共 n 部分（此时 pages 里放的是片段文本，页码不变） */
  part?: { i: number; n: number };
}

/**
 * 单页文本超过上限时按空行段落切段（docx 没有页可数，整份是一个伪页，只按页数分块等于没分）：
 * 先统一换行符，再按「连续两个及以上换行」切段（连续多个空行按一个空行处理——只折空白、不丢字）；
 * 段内贪心装到上限（含拼接用的两个换行），单个超长段落按上限硬切。
 */
function splitLongPage(text: string, maxChars: number): string[] {
  const paras = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const segs: string[] = [];
  let cur = '';
  for (const p of paras) {
    if (p.length > maxChars) {
      if (cur) {
        segs.push(cur);
        cur = '';
      }
      for (let i = 0; i < p.length; i += maxChars) segs.push(p.slice(i, i + maxChars));
      continue;
    }
    if (cur && cur.length + p.length + 2 > maxChars) {
      segs.push(cur);
      cur = '';
    }
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) segs.push(cur);
  return segs;
}

function sumChars(pages: TenderPage[]): number {
  return pages.reduce((s, p) => s + (p.text ?? '').length, 0);
}

/**
 * 把逐页文本打包成块。逐页贪心装填，页数或字符数任一到上限就开新块；
 * 开新块时以前一块的末 overlap 页开头（重叠页计入新块的两个上限，放不下就逐页减少重叠；
 * 前一块不足 2 页、或前一块之后紧跟伪页切片时不重叠）；
 * 单页文本超过 maxChars 的页先切成片段，每段自成一块并标 part；空文本页照常占位。
 */
export function planTenderChunks(
  pages: TenderPage[],
  maxPages: number = CHUNK_PAGES,
  maxChars: number = CHUNK_MAX_CHARS,
  overlap: number = CHUNK_OVERLAP_PAGES,
): TenderChunk[] {
  const chunks: TenderChunk[] = [];
  let cur: { chunk: TenderChunk; chars: number } | null = null;
  // 上一个按页装填的块的页；伪页切片之后为空——切片之后的块从下一页重新开始，不带重叠
  let prevTail: TenderPage[] = [];

  const flush = () => {
    if (!cur) return;
    chunks.push(cur.chunk);
    prevTail = cur.chunk.pages;
    cur = null;
  };

  for (const p of pages) {
    const text = p.text ?? '';
    if (text.length > maxChars) {
      flush();
      const segs = splitLongPage(text, maxChars);
      segs.forEach((seg, k) => {
        chunks.push({
          index: chunks.length,
          from: p.page,
          to: p.page,
          pages: [{ page: p.page, text: seg }],
          overlap: 0,
          part: { i: k + 1, n: segs.length },
        });
      });
      prevTail = [];
      continue;
    }
    if (cur && (cur.chunk.pages.length >= maxPages || cur.chars + text.length > maxChars)) {
      flush();
    }
    if (!cur) {
      // 新块以前一块的末几页开头：跨边界的条款在后一块里才是完整的。
      // 前一块不足 2 页时不重叠（整块都是重复就没有意义）。
      const n = Math.min(overlap, Math.max(0, prevTail.length - 1));
      let seed = n > 0 ? prevTail.slice(-n) : [];
      // 重叠页计入新块的两个上限：放不下就从最早的重叠页起逐页让出。
      //（maxPages 那一项是构造不变量的防守——seed 最多 prevTail−1 ≤ maxPages−1 页，实际会触发的只有字数上限）
      while (
        seed.length &&
        (seed.length + 1 > maxPages || sumChars(seed) + text.length > maxChars)
      ) {
        seed = seed.slice(1);
      }
      cur = {
        chunk: {
          index: chunks.length,
          from: (seed[0] ?? p).page,
          to: p.page,
          pages: [...seed],
          overlap: seed.length,
        },
        chars: sumChars(seed),
      };
    }
    cur.chunk.pages.push({ page: p.page, text });
    cur.chunk.to = p.page;
    cur.chars += text.length;
  }
  flush();
  return chunks;
}

/** 给模型看的块位置说明：`第X至Y页，全文共N页`（单页 `第X页`；切片在页码后加 `，第i/n部分`） */
export function chunkLabel(c: TenderChunk, totalPages: number): string {
  const range = c.from === c.to ? `第${c.from}页` : `第${c.from}至${c.to}页`;
  const part = c.part ? `，第${c.part.i}/${c.part.n}部分` : '';
  return `${range}${part}，全文共${totalPages}页`;
}
