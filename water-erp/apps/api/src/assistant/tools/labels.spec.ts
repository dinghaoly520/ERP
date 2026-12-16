import { keyOfLabel, ANNOUNCEMENT_TYPE_LABEL, PMI_STATUS_LABEL, STAGE_LABEL, CONTRACT_STATUS_LABEL } from './labels';

describe('助手标签单源（2026-12-11）', () => {
  it('投标阶段与共享包六名一致', () => {
    expect(STAGE_LABEL.ABORTED).toBe('流标');
  });

  it('项目管理状态与合同状态取工作台的标签', () => {
    expect(PMI_STATUS_LABEL.ACTIVE).toBe('进行中');
    expect(PMI_STATUS_LABEL.RECYCLED).toBe('已移除');
    expect(CONTRACT_STATUS_LABEL.drafting).toBe('草拟');
  });

  it('「中标公告」反查落在在用的 WIN_BID_NOTICE，不落到已退役的 PRE_WIN_NOTICE', () => {
    expect(keyOfLabel(ANNOUNCEMENT_TYPE_LABEL, '中标公告')).toBe('WIN_BID_NOTICE');
  });

  it('旧叫法与入口名仍能反查：在办→ACTIVE、回收站→RECYCLED', () => {
    expect(keyOfLabel(PMI_STATUS_LABEL, '在办')).toBe('ACTIVE');
    expect(keyOfLabel(PMI_STATUS_LABEL, '回收站')).toBe('RECYCLED');
  });
});
