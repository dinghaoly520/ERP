import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripComments } from './__tests__/helpers/strip-comments';

// 专家库的破坏性动作与留痕（审计第 4 处，2026-12-08）——工作台这一侧的读源码用例都放在这一个文件里。
// 页面没有 DOM 测试环境，渲染出来是什么样另走浏览器走查；这里守的是文案与判定写法的口径，
// 任一头被改回旧写法就红。

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

test('清空名单弹窗：说明与提示跟后端挡闸一致（2026-12-08 审计第 4 处）', () => {
  /** 专家库页，去掉注释——被注释掉的旧文案不算在用 */
  const page = stripComments(read('../app/(main)/expert/repository/page.tsx'));

  // 旧口径的两句不再出现：清空只对没上过项目的专家生效，「评审记录保留」留着会让人以为上过项目的也能清
  assert.doesNotMatch(page, /评审记录已保留/);
  assert.doesNotMatch(page, /参与开标\/评标中项目的专家会被后端拒绝/);
  // 新口径：说明只删名单与随账号档案；正文点明上过项目的不能在这里清空、走「先停用、再退库」
  assert.match(page, /勾选要删除的专家——只删名单与随账号档案/);
  assert.match(page, /上过项目的专家不能在这里清空/);
  assert.match(page, /先停用、再「退库」/);
  // 指引要说完：停用会让在途的专家立刻进不来——正在参加开评标的先等项目结束（终审 2026-12-08）
  assert.match(page, /正在参加开评标的专家请等项目结束（或流标）后再办理/);
  // 成功提示：只报人数，不带「评审记录已保留」
  assert.match(page, /toast\.success\(`已清空专家名单 \$\{[\w.]+\} 名`\)/);

  // 「上过项目」的判定：有任一未婉拒的工作位，不看阶段——与后端清空名单挡闸同口径
  assert.match(page, /const everBoundOf = \([^)]*\) => rows\.some\(\s*\w+ => \w+\.invitationStatus !== 'declined'\s*\)/);
  // 定义之外还要有调用（定义那一行写的是 `everBoundOf = (`，不在这个计数里）
  assert.ok((page.match(/everBoundOf\(/g) ?? []).length >= 1, '定义之外还要有调用');

  // 徽标：在评中的仍标「在评中」；其余上过项目的标「上过项目」（警示色），不重复标
  const badgeLine = page.split('\n').find(l => l.includes('>上过项目</span>'));
  assert.ok(badgeLine, '名单行里要有「上过项目」徽标');
  assert.match(badgeLine!, /\{!live && bound &&/);
  assert.match(badgeLine!, /bg-\[color-mix\(in_oklch,var\(--warning\)_12%,transparent\)\]/);
  // 文字要压深：原色压在 12% 同色底上走查量出来只有 1.86:1，看不出等于没加（工作台里已有的压深写法）
  assert.match(badgeLine!, /font-bold text-\[color-mix\(in_oklch,var\(--warning\)_70%,black\)\]">上过项目<\/span>/);

  // 指引走得通：同一页上有「退库」按钮
  assert.match(page, />退库<\/button>/);
});

test('种子导入已下线：工作台转发白名单里不再有它（2026-12-08 审计第 4 处）', () => {
  /** 工作台的接口转发（proxy.ts），去掉注释 */
  const proxy = stripComments(read('../proxy.ts'));
  assert.doesNotMatch(proxy, /import-from-seed/);
  // 对照：同一个白名单里 CSV 导入那一条还在——列举没有失效，「不在」才说明是删了
  assert.match(proxy, /'\/api\/expert-admin\/import-csv'/);
});

test('批量画像：请求带上项目，调用处传的是当前项目（2026-12-08 审计第 4 处）', () => {
  const api = stripComments(read('api/expert.ts'));
  assert.match(api, /export function fetchExtractionProfiles\(projectId: string, userIds: string\[\]\)/);
  assert.match(api, /'\/expert-admin\/extract\/profiles', \{ projectId, userIds \}/);
  const page = stripComments(read('../app/(main)/expert/extract/page.tsx'));
  const calls = [...page.matchAll(/fetchExtractionProfiles\(([^)]*)\)/g)];
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].replace(/\s+/g, ''), 'pid,needIds');
  const effect = page.slice(page.indexOf('const profileFetchedKeyRef'), page.indexOf('alternativeExperts, pid]'));
  // 截出来的是那一段：起点找得到、终点在起点之后
  assert.ok(page.indexOf('const profileFetchedKeyRef') >= 0 && page.indexOf('alternativeExperts, pid]') > page.indexOf('const profileFetchedKeyRef'));
  assert.match(effect, /!pid/);      // 没有项目时不发请求
  // 同一批人在另一个项目下要重新拉（明文还是掩码按项目判）：去重键里带上项目
  assert.match(effect, /const key = `\$\{pid\}\|\$\{needIds\.sort\(\)\.join\(','\)\}`;/);
});

test('身份证号必填：录入弹窗与导入组件的说明不再提默认口令，必填说明带上身份证号（2026-12-08 审计第 4 处）', () => {
  const entry = stripComments(read('../components/expert/expert-entry-dialog.tsx'));
  const csv = stripComments(read('../components/expert/expert-csv-actions.tsx'));
  // 没有默认口令这回事了：证号必填，口令缺省等于证号
  assert.doesNotMatch(entry, /默认口令/);
  assert.doesNotMatch(csv, /默认口令/);
  // 导入组件的必填说明带上身份证号
  assert.match(csv, /姓名、专业领域、身份证号必填/);
  assert.match(csv, /必填姓名\/专业领域\/身份证号/);
  // 对照：「初始口令=身份证号」这两处还在——上面两句不是把说明整句删了
  assert.match(entry, /初始口令=身份证号/);
  assert.match(csv, /初始口令=身份证号/);
});
