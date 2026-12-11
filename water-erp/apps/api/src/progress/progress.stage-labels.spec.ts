import { PMI_STAGE_LABEL } from '@water-erp/shared';
import { STAGE_LABELS } from './progress.service';

describe('项目管理阶段名单源（2026-12-11）', () => {
  it('共享包 PMI_STAGE_LABEL 与 progress.service 的 STAGE_LABELS 同名', () => {
    for (const [key, label] of Object.entries(STAGE_LABELS)) {
      expect(PMI_STAGE_LABEL[key]).toBe(label);
    }
    for (const [key, label] of Object.entries(PMI_STAGE_LABEL)) {
      if (key === 'ARCHIVED') continue; // 已归档是收尾后的展示位，不是流程阶段
      expect(STAGE_LABELS[key as keyof typeof STAGE_LABELS]).toBe(label);
    }
  });
});
