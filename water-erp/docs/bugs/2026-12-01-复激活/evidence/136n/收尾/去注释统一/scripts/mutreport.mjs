// 把变异自查的结果（JSON）按预期核对后打成表。红绿从 JSON 里数；tests !== 8（语法或加载出错）一律当失败不计入抓住。
// 用法：node /tmp/136sc/mutreport.mjs
import { readFileSync } from 'node:fs';
const R = JSON.parse(readFileSync('/tmp/136sc/logs/mutation-results.json', 'utf8'));
const C = JSON.parse(readFileSync('/tmp/136sc/logs/mutation-corpus.json', 'utf8'));
const by = (f) => R.filter(f);
const verdict = (r) => (r.crash || r.tests !== 8 ? `异常(${r.status}/${r.tests})` : r.red ? '红' : '绿');
let bad = 0;
const note = (ok) => { if (!ok) bad += 1; return ok ? '✓' : '✗'; };

const badCount = by((r) => r.crash || r.tests !== 8).length;
if (badCount > 0) bad += badCount;
console.log(`共 ${R.length} 次运行；崩或未跑满 8 条的：${badCount} 次（应为 0）`);

console.log('\n== A. 原版：I1–I7 应当只有第 8 条红并点名该文件，base 与 C1–C5 应当 8/8 绿');
const base = by((r) => !r.helperMut && !r.testMut);
const scenarioNames = [...new Set(base.map((r) => r.scenario))];
for (const s of scenarioNames) {
  for (const r of base.filter((x) => x.scenario === s)) {
    const wantRed = s && /^I/.test(s);
    const ok = wantRed
      ? r.red && r.tests === 8 && r.pass === 7 && r.failingIdx.length === 1 && r.failingIdx[0] === 8 && r.named.length === 1
      : !r.red && r.tests === 8 && r.pass === 8 && r.named.length === 0;
    console.log(`  ${note(ok)} ${r.flavor}/${r.runner}  ${s ?? '(无场景)'}  →  ${verdict(r)}（过 ${r.pass}/8）红的用例序号 ${JSON.stringify(r.failingIdx)}${r.named.length ? `  点名 ${JSON.stringify(r.named)}` : ''}`);
  }
}

console.log('\n== B. 共用文件的变异体（16 个应抓 + 1 个 H14 预期存活拿语料对照）');
const REQUIRED = {
  H1: [1, 2, 3], H2: [3], H3: [1, 3, 4, 6], H4: [4], H5: [1], H6: [1, 3, 6], H7: [6], H8: [1, 6], H9: [1, 6],
  H10: [1, 4, 6], H11: [1, 5], H12: [1, 3, 4], H13: [1, 2, 3, 6], H14: [], H18: [3], H19: [1, 2], H21: [1, 2],
};
let helperKilled = 0; let helperTotal = 0;
for (const hm of [...new Set(by((r) => r.helperMut).map((r) => r.helperMut))]) {
  const code = hm.split(' ')[0];
  const rows = ['expert', 'web'].map((f) => by((x) => x.helperMut === hm && x.flavor === f)[0]);
  const req = REQUIRED[code];
  if (req.length) helperTotal += 1;
  const okAll = rows.every((r) => r.tests === 8 && (req.length ? r.red : !r.red));
  const okReq = rows.every((r) => req.every((n) => r.failingIdx.includes(n)));
  if (req.length && okAll && okReq) helperKilled += 1;
  console.log(`  ${note(okAll && okReq)} ${hm}`);
  for (const r of rows) console.log(`       ${r.flavor}/${r.runner} → ${verdict(r)}  红的用例 ${JSON.stringify(r.failingIdx)}`);
}
console.log(`  共用文件的变异体：应当被抓的 ${helperTotal} 个，两种运行方式下都按预期抓到 ${helperKilled} 个`);

console.log('\n== C. 绊线与「怎么认」的变异体（13 个，全应被抓）');
const EXPECT = {
  S1: ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7'],
  S6: ['I1', 'I2', 'I3', 'I5', 'I6', 'I7'],
  S7: ['base', 'C1', 'C2', 'C3', 'C4', 'C5'],
  S7b: ['base', 'C1', 'C2', 'C3', 'C4', 'C5'],
  S2: ['base'], S3: ['I7'], S4: ['base'], S5: ['base'], S8: ['base'],
  T1: ['base'], T2: ['base'], T3: ['base'], T5: ['base'],
};
const codeOf = (s) => (s ?? 'base').split(' ')[0];
let testKilled = 0; let testTotal = 0;
for (const tm of [...new Set(by((r) => r.testMut).map((r) => r.testMut))]) {
  const code = tm.split(' ')[0];
  const rows = by((x) => x.testMut === tm);
  const diffs = [];
  for (const r of rows) {
    const o = base.find((x) => x.flavor === r.flavor && x.scenario === r.scenario);
    const key = `${r.flavor}:${codeOf(r.scenario)}`;
    if (verdict(o) !== verdict(r)) diffs.push(key);
  }
  const exp = EXPECT[code];
  testTotal += 1;
  const allFull = rows.every((r) => r.tests === 8);
  const ok = allFull
    && exp.every((d) => diffs.some((k) => k === `expert:${d}` || k === `web:${d}`))
    && diffs.every((k) => exp.some((d) => k === `expert:${d}` || k === `web:${d}`));
  if (ok) testKilled += 1;
  const failIds = [...new Set(rows.flatMap((r) => r.failingIdx))].sort((a, b) => a - b);
  console.log(`  ${note(ok)} ${tm}：不同场景 ${diffs.length} 个 ${JSON.stringify(diffs)}；红的用例序号 ${JSON.stringify(failIds)}`);
}
console.log(`  绊线与「怎么认」的变异体：应当被抓的 ${testTotal} 个，按预期抓到 ${testKilled} 个`);

console.log('\n== D. 语料对照');
const c1 = C.helperFiles === C.helperSame && C.crlf.sameLines === true;
console.log(`  ${note(c1)} H14（预期存活）：五个门户 src 下 ${C.helperFiles} 个源码与样式文件，原版与变异体输出逐字相同 ${C.helperSame} 个（仅 CRLF 文本行尾多留 \\r，行数相同=${C.crlf.sameLines}，且五个门户 src 下 CRLF 文件数为 0）`);
console.log(`  ℹ T5（已被第 7 条抓住）：六个门户 ${C.recognizerFiles} 个用例文件里，原版与变异体在 ${C.recognizerDiff.length} 个文件上不同（${C.recognizerDiff.join('；')}——该文件确实有未转义的量词 * 紧跟 /，证明 CLOSER 要求转义反斜杠有真实用处）`);

console.log(`\n与预期不符的地方：${bad}`);
process.exit(bad ? 1 : 0);
