import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SasacProjectRowDto, SasacPublishConfirmDto, SasacPublishDto } from './sasac.dto';

/** 与全局 ValidationPipe({ whitelist: true, transform: true }) 同口径：先 plainToInstance 再 validate({ whitelist: true })。
 *  validate 会就地剥除未声明属性，故返回实例本身供断言剥除结果。 */
async function check(payload: Record<string, unknown>) {
  const inst = plainToInstance(SasacPublishDto, payload);
  const errors = await validate(inst, { whitelist: true });
  return { inst, errors, props: errors.map((e) => e.property).sort() };
}

const INTERNAL_KEYS = ['id', 'archived', 'steps', 'isTemporary'];
const TABLE_PROPS = ['orgTree', 'projects', 'suppliers'];

describe('SasacPublishDto', () => {
  it('三表必填：{ projects: [] } 报 suppliers / orgTree；{} 三表皆报（缺键是 @IsArray 400，不被默认值兜成空表）', async () => {
    const one = await check({ projects: [] });
    expect(one.props).toEqual(['orgTree', 'suppliers']);

    const none = await check({});
    expect(none.props).toEqual(TABLE_PROPS);
    for (const e of none.errors) expect(e.constraints).toHaveProperty('isArray');

    // publish 端点用的是 Confirm 子类——同样三表必填
    const confirm = await validate(plainToInstance(SasacPublishConfirmDto, { confirmIncomplete: true }), { whitelist: true });
    expect(confirm.map((e) => e.property).sort()).toEqual(TABLE_PROPS);
  });

  it('行上的内部键 id / archived / steps / isTemporary 被 whitelist 剥除，零错误', async () => {
    const { inst, errors } = await check({
      companyId: 'co-sjy',
      projects: [{ name: '钻机采购', purchaserCode: '915101002068004920', budgetAmount: 1000000, id: 'p-1', archived: true, steps: [{ name: '合同' }], isTemporary: true }],
      suppliers: [{ name: '某公司', creditCode: '915100000000000001' }],
      orgTree: [{ creditCode: '915100000000000001', parentId: 'p-root' }],
    });
    expect(errors).toHaveLength(0);
    expect(inst.projects[0]).toBeInstanceOf(SasacProjectRowDto);
    const row = inst.projects[0] as Record<string, unknown>;
    for (const k of INTERNAL_KEYS) expect(row).not.toHaveProperty(k);
    expect(Object.keys(row).sort()).toEqual(['budgetAmount', 'name', 'purchaserCode']);
  });

  it('数值列：空串与 null 均放行（未填写由完备性检查判定，不是 400）', async () => {
    expect((await check({ projects: [{ name: 'a', budgetAmount: '' }], suppliers: [], orgTree: [] })).errors).toHaveLength(0);
    expect((await check({ projects: [{ name: 'a', budgetAmount: null }], suppliers: [], orgTree: [] })).errors).toHaveLength(0);
    expect((await check({ projects: [{ name: 'a', awardAmount: '' }], suppliers: [], orgTree: [] })).errors).toHaveLength(0);
  });
});
