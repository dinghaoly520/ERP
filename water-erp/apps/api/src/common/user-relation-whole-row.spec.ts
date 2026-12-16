import * as fs from 'node:fs';
import * as path from 'node:path';
import { Prisma } from '@prisma/client';
import { stripComments } from '../../test/helpers/strip-comments';

const SRC_ROOT = path.resolve(__dirname, '..');
/** 在册登记的路径都相对 apps/api（带 `src/` 前缀），与规范、文档里的写法一致 */
const API_ROOT = path.resolve(__dirname, '../..');

/**
 * 登记在册的整行读法（相对 apps/api 的路径 :: 关系名）。行号会漂，所以按「文件 :: 关系名」认、再数处数。
 * 每一处都写明账号行为什么不会跟着响应出去；新增一处先想清楚，再来登记。
 */
const REGISTERED: Record<string, { count: number; why: string }> = {
  'src/ca/ca-auth.controller.ts :: user': { count: 1, why: '证书登录：取绑定的账号判状态，响应只回令牌、角色与账号名' },
  'src/company/company.controller.ts :: users': { count: 1, why: '按公司数账号人数（_count），不是关系行' },
  'src/procurements/procurements.service.ts :: createdBy': { count: 1, why: '台账列表：行经 formatRound 映射成显式字段，创建人只出姓名、单位与联系电话' },
  'src/supplier/supplier.service.ts :: user': { count: 1, why: '注册审批：内部读账号状态，不回账号行' },
};

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** 指向账号（User 模型）的关系字段名——表里加了新的账号关系、客户端重新生成后自动纳入 */
function userRelationNames(): string[] {
  const names = new Set<string>();
  for (const model of Prisma.dmmf.datamodel.models) {
    for (const field of model.fields) {
      if (field.kind === 'object' && field.type === 'User') names.add(field.name);
    }
  }
  return [...names].sort();
}

/** `include` 与 `select` 两种写法都算：关系名后面跟着 `: true` */
function wholeRowReads(code: string, names: string[]): Array<{ name: string; line: number }> {
  const pattern = new RegExp(`(?<![\\w$.])(${names.join('|')})\\s*:\\s*true\\b`, 'g');
  const found: Array<{ name: string; line: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(code)) !== null) {
    found.push({ name: m[1], line: code.slice(0, m.index).split('\n').length });
  }
  return found;
}

describe('关联账号的查询不整行带出（审计 N4-1 同款写法绊线）', () => {
  const names = userRelationNames();

  it('账号关系名读得出，且包含项目上的两个', () => {
    expect(names).toEqual(expect.arrayContaining(['createdBy', 'terminatedBy', 'user']));
  });

  it('写法认得对：整行算、按列取不算、注释里的不算', () => {
    const sample = [
      'const a = { include: { createdBy: true } };',
      'const b = { select: { createdBy: { select: { displayName: true } } } };',
      'const c = { where: { createdBy: { id: "x" } } };',
      '// const d = { include: { terminatedBy: true } };',
      'const e = { data: { someFlag: true } };',
    ].join('\n');
    expect(wholeRowReads(stripComments(sample), names)).toEqual([{ name: 'createdBy', line: 1 }]);
  });

  it('整行读法只有登记在册的几处，处数也对得上', () => {
    const found = new Map<string, string[]>();
    for (const file of walkTs(SRC_ROOT)) {
      const rel = path.relative(API_ROOT, file).split(path.sep).join('/');
      const code = stripComments(fs.readFileSync(file, 'utf8'), { keepLines: true });
      for (const site of wholeRowReads(code, names)) {
        const key = `${rel} :: ${site.name}`;
        found.set(key, [...(found.get(key) ?? []), `${rel}:${site.line}`]);
      }
    }
    const unregistered = [...found]
      .filter(([key]) => !(key in REGISTERED))
      .map(([key, where]) => `${key}（${where.join('、')}）`);
    const mismatched = [...found]
      .filter(([key, where]) => key in REGISTERED && where.length !== REGISTERED[key].count)
      .map(([key, where]) => `${key}：在册 ${REGISTERED[key].count} 处，现有 ${where.length} 处（${where.join('、')}）`);
    const stale = Object.keys(REGISTERED).filter((key) => !found.has(key));
    expect({ 未登记: unregistered, 处数不对: mismatched, 已不存在: stale }).toEqual({ 未登记: [], 处数不对: [], 已不存在: [] });
  });
});
