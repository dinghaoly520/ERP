import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SUNSHINE_RESULT_CONTENT_MAX,
  defaultSunshineResultConfig,
  defaultSunshineResultContent,
  describeSunshineResultRecord,
  validateSunshineResultConfig,
} from './sunshine-award-result';

const STATUS = {
  planUnique: 'pmi-1',
  packageName: '钻机采购',
  winner: { supplierName: '甲公司', creditCode: '91510000MA000000XX', winningAmount: 118.5 },
  record: null,
};
const CONFIG = { content: '内容', issueUserName: '张三', isPublicityPublish: 1 as const, companyUnique: '91510000MA000000XX' };

test('默认配置：公示稿 = 项目名 + 中标人 + 中标金额（万元去尾零）；发布人 = 当前登录人、供应商标识 = 信用代码', () => {
  const cfg = defaultSunshineResultConfig(STATUS, '张三');
  assert.equal(cfg.content, '钻机采购已完成评标并确定中标人。中标人：甲公司，中标金额 118.5 万元。特此公示。');
  assert.equal(cfg.issueUserName, '张三');
  assert.equal(cfg.isPublicityPublish, 1);
  assert.equal(cfg.companyUnique, '91510000MA000000XX');
  assert.equal(defaultSunshineResultContent({ packageName: 'P', supplierName: '乙', winningAmount: 150 }), 'P已完成评标并确定中标人。中标人：乙，中标金额 150 万元。特此公示。');
});

test('默认配置：金额缺失不写金额句；无推荐中标人 → 空稿空标识（由校验点名）', () => {
  assert.equal(
    defaultSunshineResultContent({ packageName: 'P', supplierName: '乙', winningAmount: null }),
    'P已完成评标并确定中标人。中标人：乙。特此公示。',
  );
  const cfg = defaultSunshineResultConfig({ ...STATUS, winner: null }, '张三');
  assert.equal(cfg.content, '');
  assert.equal(cfg.companyUnique, '');
});

test('校验：公示内容 / 发布人 / 供应商标识必填，长度按文档（5000 / 100 字）', () => {
  assert.equal(validateSunshineResultConfig(CONFIG), null);
  assert.match(validateSunshineResultConfig({ ...CONFIG, content: '  ' }) ?? '', /结果公示内容/);
  assert.equal(validateSunshineResultConfig({ ...CONFIG, content: '字'.repeat(SUNSHINE_RESULT_CONTENT_MAX) }), null);
  assert.match(validateSunshineResultConfig({ ...CONFIG, content: '字'.repeat(SUNSHINE_RESULT_CONTENT_MAX + 1) }) ?? '', /5000/);
  assert.match(validateSunshineResultConfig({ ...CONFIG, issueUserName: '' }) ?? '', /发布人$/);
  assert.match(validateSunshineResultConfig({ ...CONFIG, issueUserName: '名'.repeat(101) }) ?? '', /100/);
  assert.match(validateSunshineResultConfig({ ...CONFIG, companyUnique: ' ' }) ?? '', /供应商标识/);
});

test('留痕文案：已推送带时间；未启用 / 本地拦下 =「未推送：原因」；平台拒绝 =「推送未成功：原因」，无原因按状态码兜底', () => {
  const base = { at: '2026-12-07T02:00:00.000Z', baseUrl: 'http://x', config: CONFIG };
  assert.match(
    describeSunshineResultRecord({ ...base, ok: true, results: [{ iface: 'SCM0005', path: '/result', status: 0, message: '成功' }] }),
    /^已推送至阳光采购平台 \d/,
  );
  assert.equal(
    describeSunshineResultRecord({ ...base, ok: false, skipped: true, results: [{ iface: 'SCM0005', path: '/result', status: -1, message: '推送未启用或未配置，请联系管理员' }] }),
    '未推送：推送未启用或未配置，请联系管理员',
  );
  assert.equal(
    describeSunshineResultRecord({ ...base, ok: false, blocked: true, results: [{ iface: 'SCM0005', path: '/result', status: -1, message: '中标供应商档案缺少统一社会信用代码，未推送' }] }),
    '未推送：中标供应商档案缺少统一社会信用代码，未推送',
  );
  assert.equal(
    describeSunshineResultRecord({ ...base, ok: false, results: [{ iface: 'SCM0005', path: '/result', status: 4, message: '主体数据缺失' }] }),
    '推送未成功：主体数据缺失',
  );
  assert.equal(
    describeSunshineResultRecord({ ...base, ok: false, results: [{ iface: 'SCM0005', path: '/result', status: 2, message: '' }] }),
    '推送未成功：来源地址未获平台许可',
  );
});

test('开标确认面板：中标通知书区块接入同步勾选、随发载荷与推送入口', () => {
  const panel = readFileSync(new URL('../components/projects/bid-confirm-panel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /SunshineAwardResultSyncRow/);
  assert.match(panel, /sunshineResult: sunshineConfig/);
  assert.match(panel, /SunshineAwardResultStatusLine/);
  assert.match(panel, /SunshineAwardResultDialog/);
  assert.match(panel, /pushSunshineAwardResult/);
  assert.match(panel, /getSunshineAwardResult/);
  // 启用先经确认（2026-12-07 用户裁定，与公告发布向导同口径）：点明判断对象与推送后果
  assert.match(panel, /本项目中标结果是否属于按规定须报送天府阳光采购平台的范围/);
});

test('中标结果配置弹窗：招标基础信息（SCM0001）只读核对段 + 中标结果段，报文预览与后端同构（基础信息阶段落「招标完成」）', () => {
  const dialog = readFileSync(new URL('../components/projects/sunshine-award-result.tsx', import.meta.url), 'utf8');
  assert.match(dialog, /title="招标基础信息" tag="SCM0001"/);
  assert.match(dialog, /title="中标结果" tag="SCM0005"/);
  assert.match(dialog, /phase: 10/);
  assert.match(dialog, /'SCM0001 招标基础信息': scm0001, 'SCM0005 中标结果': scm0005/);
});
