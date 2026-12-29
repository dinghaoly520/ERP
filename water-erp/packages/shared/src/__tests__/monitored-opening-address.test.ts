import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MONITORED_OPENING_ADDRESSES,
  normalizeOpeningAddress,
  isMonitoredOpeningAddress,
  suggestMonitoredOpeningAddress,
} from '../monitored-opening-address';

const CANONICAL = MONITORED_OPENING_ADDRESSES[0].address;

test('归一化：空白/全角/大小写/座→栋/层→楼/汉字楼层数字/3F', () => {
  assert.equal(normalizeOpeningAddress(' 水发科创中心 B栋3楼 采购中心 '), normalizeOpeningAddress('水发科创中心B栋3楼采购中心'));
  assert.equal(normalizeOpeningAddress('水发科创中心Ｂ座３楼采购中心'), normalizeOpeningAddress('水发科创中心B栋3楼采购中心'));
  assert.equal(normalizeOpeningAddress('水发科创中心B栋三层采购中心'), normalizeOpeningAddress('水发科创中心B栋3楼采购中心'));
  assert.equal(normalizeOpeningAddress('水发科创中心B栋3F'), normalizeOpeningAddress('水发科创中心B栋3楼'));
  assert.equal(normalizeOpeningAddress(null), '');
});

test('精确判定：规范地址与常见等价写法放行，其余拒绝', () => {
  assert.equal(isMonitoredOpeningAddress(CANONICAL), true);
  assert.equal(isMonitoredOpeningAddress('四川省成都市 水发科创中心B座三层 采购中心'), true);
  assert.equal(isMonitoredOpeningAddress('水发科创中心B栋3楼采购中心'), true);
  assert.equal(isMonitoredOpeningAddress('成都市高新区天府大道北段1号'), false);
  assert.equal(isMonitoredOpeningAddress('水发科创中心C栋3楼采购中心'), false); // 楼栋不同=不同地点
  // 铁律钉死：闸只认对称去缀后的精确相等，任何包含关系都不放行（包含/相似只在 suggest 侧）
  assert.equal(isMonitoredOpeningAddress('水发科创中心B栋3楼'), false);       // 无「采购中心」尾
  assert.equal(isMonitoredOpeningAddress('四川省成都市水发科创中心B栋3楼采购中心旁'), false); // 尾部多字
  assert.equal(isMonitoredOpeningAddress('采购中心'), false);                  // 仅尾段
  // 去缀只剥前导行政区划：内部夹的「市」不许被剥掉（全局剥 市|省 会把它误判成规范地址）
  assert.equal(isMonitoredOpeningAddress('成都市水发市科创中心B栋3楼采购中心'), false); // 内部夹字
  assert.equal(isMonitoredOpeningAddress(''), false);
  assert.equal(isMonitoredOpeningAddress(null), false);
});

test('相似提示：去省市区缀后包含或高相似 → 建议规范地址；已精确匹配/不相似/空 → null', () => {
  assert.equal(suggestMonitoredOpeningAddress('科创中心B栋3楼采购中心'), CANONICAL);
  assert.equal(suggestMonitoredOpeningAddress('成都 科创中心 B栋 3楼 采购中心'), CANONICAL);
  assert.equal(suggestMonitoredOpeningAddress(CANONICAL), null);            // 已精确匹配不再提示
  assert.equal(suggestMonitoredOpeningAddress('天府大道北段1号'), null);
  assert.equal(suggestMonitoredOpeningAddress(''), null);
  assert.equal(suggestMonitoredOpeningAddress(null), null);
});
