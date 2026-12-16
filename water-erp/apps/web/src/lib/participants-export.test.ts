import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildParticipantsWorkbook, participantsExportFilename } from './participants-export';
import type { ParticipantsResult } from './api/announcement';

/**
 * 公告「投标情况」Excel 导出（2026-12-16 用户裁定：按钮仅加在信息发布中心列表弹窗）：
 * 用真实 exceljs 跑，按单元格断言——概况/统计行、列序与表头、行映射（空值空串、已撤回、同 IP 标记）、文件名回落。
 * 时间列随运行时区变化（CI 跑在 UTC），只断言有无、不断言字面。
 */

const fixture: ParticipantsResult = {
  project: { name: '某水库除险加固', projectCode: 'SWHI-TP-202601', stage: 'SUBMIT', deadline: '2026-01-15T10:00:00+08:00' },
  suppliers: [
    { supplierName: '甲公司', tags: ['水利施工', '一级'], downloadCount: 3, submitted: true, withdrawn: false,
      lastDownloadAt: '2026-01-02T09:00:00+08:00', lastDownloadIp: '1.1.1.1',
      intentConfirmedAt: '2026-01-01T09:00:00+08:00', confirmedIp: '1.1.1.1',
      submittedAt: '2026-01-14T16:00:00+08:00', submittedIp: '1.1.1.1' },
    // 乙公司 confirmedIp 与甲公司同用 1.1.1.1 → 该 IP 被 ≥2 家共用（同一家多个操作同 IP 不算）
    { supplierName: '乙公司', tags: [], downloadCount: 0, submitted: false, withdrawn: true, confirmedIp: '1.1.1.1' },
    { supplierName: '丙公司', tags: [], downloadCount: 1, submitted: false, withdrawn: false,
      lastDownloadAt: '2026-01-03T09:00:00+08:00', lastDownloadIp: '2.2.2.2' },
  ],
  stats: { total: 3, submitted: 1, intentConfirmed: 1 },
  hasBidDocument: true,
};

test('概况/统计行 + 列序 + 行映射 + 同 IP 标记', () => {
  const wb = buildParticipantsWorkbook(fixture);
  const ws = wb.worksheets[0];
  assert.equal(ws.name, '投标情况');
  assert.match(ws.getRow(1).getCell(1).text, /某水库除险加固/);
  assert.match(ws.getRow(1).getCell(1).text, /SWHI-TP-202601/);
  assert.match(ws.getRow(1).getCell(1).text, /加密投递/); // STAGE_LABEL.SUBMIT
  assert.match(ws.getRow(1).getCell(1).text, /截止 2026/);
  assert.match(ws.getRow(2).getCell(1).text, /参与 3 家/);
  assert.match(ws.getRow(2).getCell(1).text, /已确认参与 1 家/);
  assert.match(ws.getRow(2).getCell(1).text, /已下载文件 2 家/); // downloadCount>0：甲、丙（乙为 0 不计）
  assert.match(ws.getRow(2).getCell(1).text, /已投递 1 家/);
  const header = ws.getRow(4).values as string[];
  assert.deepEqual(header.slice(1), ['序号', '供应商', '业务标签', '投递状态', '下载次数', '最近下载时间', '最近下载 IP', '确认参与时间', '确认参与 IP', '投递时间', '投递 IP', '同 IP 多家']);
  // 甲公司：全字段
  assert.equal(ws.getRow(5).getCell(1).value, 1);
  assert.equal(ws.getRow(5).getCell(2).value, '甲公司');
  assert.equal(ws.getRow(5).getCell(3).value, '水利施工、一级');
  assert.equal(ws.getRow(5).getCell(4).value, '已投递');
  assert.equal(ws.getRow(5).getCell(5).value, 3);
  assert.ok(String(ws.getRow(5).getCell(6).value).length > 0); // 最近下载时间
  assert.equal(ws.getRow(5).getCell(7).value, '1.1.1.1');
  assert.ok(String(ws.getRow(5).getCell(8).value).length > 0); // 确认参与时间
  assert.equal(ws.getRow(5).getCell(11).value, '1.1.1.1');
  assert.equal(ws.getRow(5).getCell(12).value, '是'); // 1.1.1.1 甲、乙共用
  // 乙公司：已撤回优先于未投递；没下载 → 时间空串；confirmedIp 命中共用
  assert.equal(ws.getRow(6).getCell(3).value, '');
  assert.equal(ws.getRow(6).getCell(4).value, '已撤回');
  assert.equal(ws.getRow(6).getCell(5).value, 0);
  assert.equal(ws.getRow(6).getCell(6).value, '');
  assert.equal(ws.getRow(6).getCell(7).value, '');
  assert.equal(ws.getRow(6).getCell(9).value, '1.1.1.1');
  assert.equal(ws.getRow(6).getCell(12).value, '是');
  // 丙公司：未投递；2.2.2.2 仅它一家 → 不标
  assert.equal(ws.getRow(7).getCell(3).value, '');
  assert.equal(ws.getRow(7).getCell(4).value, '未投递');
  assert.equal(ws.getRow(7).getCell(12).value, '');
  // 没有第四行数据
  assert.equal(ws.getRow(8).getCell(2).value, null);
});

test('项目为 null：概况行只写统计，表头紧随；供应商空数组也可导出（概况 + 空表）', () => {
  const ws = buildParticipantsWorkbook({ ...fixture, project: null }).worksheets[0];
  assert.match(ws.getRow(1).getCell(1).text, /^统计：参与 3 家/);
  assert.doesNotMatch(ws.getRow(1).getCell(1).text, /项目：/);
  assert.equal(ws.getRow(3).getCell(1).value, '序号');
  assert.equal(ws.getRow(4).getCell(2).value, '甲公司');

  const empty = buildParticipantsWorkbook({ ...fixture, project: null, suppliers: [], stats: { total: 0, submitted: 0, intentConfirmed: 0 } }).worksheets[0];
  assert.match(empty.getRow(1).getCell(1).text, /参与 0 家/);
  assert.equal(empty.getRow(3).getCell(1).value, '序号');
  assert.equal(empty.getRow(4).getCell(2).value, null);
});

test('样式：表头加粗 + 底色；「同 IP 多家」为「是」的单元格红字，其余不染色', () => {
  const ws = buildParticipantsWorkbook(fixture).worksheets[0];
  const headerCell = ws.getRow(4).getCell(1);
  assert.equal(headerCell.font?.bold, true);
  assert.equal((headerCell.fill as { fgColor: { argb: string } }).fgColor.argb, 'FFEEF3FB');
  assert.equal(ws.getRow(5).getCell(12).font?.color?.argb, 'FFDC2626');
  assert.equal(ws.getRow(6).getCell(12).font?.color?.argb, 'FFDC2626');
  assert.equal(ws.getRow(7).getCell(12).font?.color, undefined);
  assert.equal(ws.getRow(7).getCell(2).font?.color, undefined);
});

test('文件名：项目编号优先，缺失回落标题前 30 字 + 时间戳；标题里的文件名禁用字符替换', () => {
  assert.match(participantsExportFilename(fixture, { id: 'a1', title: 'T' }), /^投标情况-SWHI-TP-202601-\d{8}-\d{4}\.xlsx$/);
  const noProj = { ...fixture, project: null };
  assert.match(participantsExportFilename(noProj, { id: 'a1', title: '某某公告标题' }), /^投标情况-某某公告标题-\d{8}-\d{4}\.xlsx$/);
  const long = '甲'.repeat(40);
  assert.match(participantsExportFilename(noProj, { id: 'a1', title: long }), /^投标情况-甲{30}-\d{8}-\d{4}\.xlsx$/);
  assert.match(participantsExportFilename(noProj, { id: 'a1', title: '某/项目:采购*公告?' }), /^投标情况-某_项目_采购_公告_-\d{8}-\d{4}\.xlsx$/);
  // 项目编号为空串时同样回落标题
  assert.match(participantsExportFilename({ ...fixture, project: { ...fixture.project!, projectCode: '' } }, { id: 'a1', title: '回落标题' }), /^投标情况-回落标题-\d{8}-\d{4}\.xlsx$/);
});
