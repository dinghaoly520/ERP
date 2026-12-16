import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';

/**
 * 公告「投标情况」导出数据接线守卫（spec docs/superpowers/specs/2026-12-16-participants-excel-export-design.md，
 * 2026-12-16 用户裁定：按钮仅加在信息发布中心列表弹窗 ParticipantsModal，详情页区块不加——
 * 两个展示面同源，用户指定单处）。页面带路由跑不了行为测试，用「读源码」守接线；
 * 单元格映射与文件名在 ../participants-export.test.ts 用真实 exceljs 守。
 */

const noticePage = stripComments(readFileSync(new URL('../../app/(main)/notice/page.tsx', import.meta.url), 'utf8'));
const detailPage = stripComments(readFileSync(new URL('../../app/(main)/notice/[id]/page.tsx', import.meta.url), 'utf8'));

const modalStart = noticePage.indexOf('function ParticipantsModal(');
const modalSrc = modalStart >= 0 ? noticePage.slice(modalStart) : '';

test('列表弹窗：标题栏右侧（headerExtra）挂「导出数据」按钮，调用 exportParticipantsToExcel，加载失败与导出中都禁用', () => {
  assert.ok(modalStart >= 0, '应存在 ParticipantsModal');
  assert.ok(
    noticePage.includes("import { exportParticipantsToExcel } from '@/lib/participants-export';"),
    '应从 lib/participants-export 引入导出函数',
  );
  assert.ok(modalSrc.includes('exportParticipantsToExcel('), '弹窗内应调用导出函数');
  assert.ok(modalSrc.includes('导出数据'), '按钮文案应为「导出数据」');
  // spec §2.2：result 为 null（加载失败）时禁用；导出中禁用防抖
  assert.ok(modalSrc.includes('disabled={!result || exporting}'), '加载失败与导出中都应禁用');
  assert.ok(modalSrc.includes('const [exporting, setExporting] = useState(false);'), '应有导出中状态');
  // 导出是异步的（writeBuffer）：须 await 后才报成功，异常经 userFacingMessage 出字
  assert.ok(modalSrc.includes('await exportParticipantsToExcel(result, { id: announcement.id, title: announcement.title })'), '应 await 导出并带公告 id/标题');
  assert.ok(modalSrc.includes("userFacingMessage(err, '导出失败，请重试')"), '失败提示应经 userFacingMessage 兜底');
  assert.ok(modalSrc.includes('toast.success(`已导出：${name}`)'), '成功提示带文件名');
  // 位置：标题栏右侧（2026-12-16 二次裁定）——经 Modal 的 headerExtra 槽位挂载（关闭按钮左侧）；
  // 源序上先于供应商明细表（按钮在 Modal 调用的 props 里，表格在 children 里）
  assert.ok(modalSrc.includes('headerExtra='), '按钮应经 headerExtra 挂在标题栏右侧');
  const btnAt = modalSrc.indexOf('导出数据');
  const tableAt = modalSrc.indexOf('<table');
  assert.ok(btnAt >= 0 && tableAt >= 0 && btnAt < tableAt, '按钮应在供应商明细表之前（标题栏）');
  assert.ok(modalSrc.includes('className="neu-btn-xs"'), '按钮用 neu-btn-xs');
  assert.ok(/<Download size=\{\d+\} \/>/.test(modalSrc), '按钮带 Download 图标');
});

test('详情页区块不挂导出（裁定：仅列表弹窗）', () => {
  assert.ok(!detailPage.includes('exportParticipantsToExcel'), '详情页不应引入导出函数');
  assert.ok(!detailPage.includes('导出数据'), '详情页不应出现「导出数据」');
});
