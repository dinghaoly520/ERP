import { Workbook, type Borders, type Worksheet } from 'exceljs';
import type { Participant, ParticipantsResult } from './api/announcement';
import { STAGE_LABEL } from '@water-erp/shared';
import { collectSharedIps } from './participant-shared-ip';

/**
 * 公告「投标情况」Excel 导出（2026-12-16 用户裁定：按钮仅加在信息发布中心列表弹窗，详情页区块不加）。
 * 纯前端 exceljs 生成、无后端改动、不加留痕（页面本身已受登录与公告可见性约束）；
 * 导出内容 = 弹窗所见全部：项目概况 + 统计 + 供应商明细。IP 明文随表（:3005 内部视图既有口径）。
 */

const SHEET_NAME = '投标情况';
const HEADERS = ['序号', '供应商', '业务标签', '投递状态', '下载次数', '最近下载时间', '最近下载 IP', '确认参与时间', '确认参与 IP', '投递时间', '投递 IP', '同 IP 多家'] as const;
const COLUMN_WIDTHS = [6, 30, 24, 10, 10, 18, 16, 18, 16, 18, 16, 12];
const LAST_COLUMN_LETTER = 'L';
const SHARED_IP_COLOR = 'FFDC2626';
const thinBorder: Partial<Borders> = {
  top: { style: 'thin', color: { argb: 'FFD3DDE8' } },
  bottom: { style: 'thin', color: { argb: 'FFD3DDE8' } },
  left: { style: 'thin', color: { argb: 'FFD3DDE8' } },
  right: { style: 'thin', color: { argb: 'FFD3DDE8' } },
};

/** 时间列：与弹窗概况「截止」同一格式（zh-CN，到分）；未发生/空值/认不出的日期出空串 */
function formatTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** 投递状态与弹窗同口径：已撤回优先于已投递 */
function statusText(s: Participant): string {
  return s.withdrawn ? '已撤回' : s.submitted ? '已投递' : '未投递';
}

/** 只构建工作簿、不触发下载——测试直接读单元格（公告标题只进文件名，这里用不到） */
export function buildParticipantsWorkbook(result: ParticipantsResult): Workbook {
  const wb = new Workbook();
  const ws = wb.addWorksheet(SHEET_NAME);
  ws.columns = COLUMN_WIDTHS.map((width) => ({ width }));

  // 概况两行（合并 A:L）：项目行 + 统计行；项目为 null（公告未关联项目/项目已删）时只写统计
  const p = result.project;
  if (p) {
    const stage = p.stage ? STAGE_LABEL[p.stage] ?? p.stage : '';
    overviewRow(ws, `项目：${p.name}（编号 ${p.projectCode || '—'}）${stage ? ` · 阶段 ${stage}` : ''} · 截止 ${p.deadline ? formatTime(p.deadline) : '—'}`);
  }
  // 「已下载文件 N 家」与弹窗同算法：downloadCount>0 的供应商数（接口 stats 不带这一项）
  const downloaded = result.suppliers.filter((s) => s.downloadCount > 0).length;
  const st = result.stats;
  overviewRow(ws, `统计：参与 ${st.total} 家 · 已确认参与 ${st.intentConfirmed} 家 · 已下载文件 ${downloaded} 家 · 已投递 ${st.submitted} 家`);
  ws.addRow([]); // 空行分隔

  // 表头：加粗 + 底色（excel-export.ts 既有写法）
  const header = ws.addRow([...HEADERS]);
  header.font = { bold: true, color: { argb: 'FF5E7EBD' }, size: 11 };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEF3FB' } };
  header.alignment = { vertical: 'middle', horizontal: 'center' };

  // 明细：同 IP 多家 = 该行任一操作 IP 命中 collectSharedIps（≥2 家共用）→「是」红字，否则空
  const sharedIps = collectSharedIps(result.suppliers);
  result.suppliers.forEach((s, idx) => {
    const ips = [s.lastDownloadIp, s.confirmedIp, s.submittedIp].filter((v): v is string => !!v);
    const shared = ips.some((ip) => sharedIps.has(ip));
    const row = ws.addRow([
      idx + 1,
      s.supplierName,
      s.tags?.length ? s.tags.join('、') : '',
      statusText(s),
      s.downloadCount,
      formatTime(s.lastDownloadAt),
      s.lastDownloadIp ?? '',
      formatTime(s.intentConfirmedAt),
      s.confirmedIp ?? '',
      formatTime(s.submittedAt),
      s.submittedIp ?? '',
      shared ? '是' : '',
    ]);
    row.alignment = { vertical: 'middle' };
    if (shared) row.getCell(HEADERS.length).font = { color: { argb: SHARED_IP_COLOR }, bold: true };
  });

  ws.eachRow((row) => {
    row.eachCell({ includeEmpty: true }, (cell) => {
      cell.border = thinBorder;
    });
  });
  return wb;
}

function overviewRow(ws: Worksheet, text: string) {
  const row = ws.addRow([text]);
  ws.mergeCells(`A${row.number}:${LAST_COLUMN_LETTER}${row.number}`);
  row.getCell(1).font = { bold: true, size: 11, color: { argb: 'FF333333' } };
  row.alignment = { vertical: 'middle' };
}

/** 文件名：投标情况-{项目编号 || 公告标题前 30 字}-{yyyyMMdd-HHmm}.xlsx（时间取本机，与页面所见一致） */
export function participantsExportFilename(
  result: ParticipantsResult,
  announcement: { id: string; title: string },
): string {
  const base = result.project?.projectCode || [...announcement.title].slice(0, 30).join('');
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `投标情况-${base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()}-${stamp}.xlsx`;
}

/** 导出并触发浏览器下载（Blob + a，照 excel-export.ts 先例），返回文件名；异常上抛由调用方 toast。 */
export async function exportParticipantsToExcel(
  result: ParticipantsResult,
  announcement: { id: string; title: string },
): Promise<string> {
  const filename = participantsExportFilename(result, announcement);
  const wb = buildParticipantsWorkbook(result);
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  return filename;
}
