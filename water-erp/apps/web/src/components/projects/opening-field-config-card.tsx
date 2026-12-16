'use client';

/**
 * 唱标字段配置卡（:3005 开标确认面板，壳 SectionCard 由宿主提供）。
 * 面向采购经办人的纯中文可视化配置：默认必唱 4 项紧凑摘要 + 附加唱标项配置 + 常用项快添。
 * 写径 PUT /bid/projects/:id/opening-field-config（{fields} 手工 / {fromTemplateId} 应用模板）；
 * OPENING/EVALUATING/ARCHIVED 后端 409 OPENING_FIELDS_LOCKED——本卡锁定态如实前置。
 */
import { useEffect, useMemo, useState } from 'react';
import { Lock, RotateCcw, Save, ScrollText } from 'lucide-react';
import { toast } from 'sonner';
import {
  setOpeningFieldConfig,
  type BidStage,
  type OpeningFieldDef,
} from '@/lib/api/bid';
import { Modal } from '@/components/workbench';
import { userFacingMessage } from '@water-erp/client';
import { resolveOpeningFieldLock } from '@/lib/opening-field-lock';
import {
  isDefaultOpeningConfig,
  materializeOpeningFields,
  openingFieldsSignature,
  toEditableOpeningFields,
  validateOpeningFields,
  type EditableOpeningField,
} from '@/lib/opening-field-helpers';
import { OpeningFieldEditor } from './opening-field-editor';
import { OpeningTemplateLibraryDialog } from './opening-template-library-dialog';

type Props = {
  bidProject: {
    id: string;
    stage: BidStage;
    openingFieldConfig?: { fields?: OpeningFieldDef[] } | null;
    submittedBidCount?: number;
  };
  onChanged: () => void;
  /** 旧轮只读回看（2026-12-07）：并入 locked——ABORTED 不在 LOCKED_STAGES，旧轮字段清单仅展示 */
  readOnly?: boolean;
  /** 非历史轮次但只读（如领导/管理员查看他人进行中项目）时覆写只读提示文案，默认保持历史轮次文案 */
  readOnlyMessage?: string;
};

export function OpeningFieldConfigCard({ bidProject, onChanged, readOnly = false, readOnlyMessage }: Props) {
  // 锁定态与提示条出字同源：首投锁定 / 开标锁定 / 旧轮回看 / 非创建人查看。
  // 项目本身已锁定时，项目级原因（已有几家提交、开标已开始）优先于「当前为只读视图」——那才是不能改的原因。
  const { editLocked, banner } = resolveOpeningFieldLock({
    stage: bidProject.stage,
    submittedBidCount: bidProject.submittedBidCount,
    readOnly,
    readOnlyMessage,
  });
  const serverSignature = useMemo(
    () => openingFieldsSignature(bidProject.openingFieldConfig?.fields),
    [bidProject.openingFieldConfig],
  );
  const [fields, setFields] = useState<EditableOpeningField[]>(() =>
    toEditableOpeningFields(JSON.parse(serverSignature) as OpeningFieldDef[]),
  );
  const [saving, setSaving] = useState(false);
  /** 模板库弹窗：false 关闭 / 'manage' 管理 / 'save' 存为模板（打开即聚焦名称输入） */
  const [libOpen, setLibOpen] = useState<false | 'manage' | 'save'>(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);

  /* eslint-disable react-hooks/set-state-in-effect -- 仅在切换项目或服务端配置指纹真实变化时同步草稿，
     避免宿主 30s 轮询或无关 WS 刷新清空编辑中的输入与待提交选项 */
  useEffect(() => {
    setFields(toEditableOpeningFields(JSON.parse(serverSignature) as OpeningFieldDef[]));
  }, [bidProject.id, serverSignature]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const materialized = useMemo(() => materializeOpeningFields(fields), [fields]);
  const dirty = useMemo(
    () => JSON.stringify(materialized) !== serverSignature,
    [materialized, serverSignature],
  );
  const alreadyDefault = useMemo(() => isDefaultOpeningConfig(materialized), [materialized]);

  const doReset = () => {
    setFields(toEditableOpeningFields(null));
    toast.success('已恢复为默认 4 项唱标字段，点击「保存配置」后生效');
  };

  const handleSave = async () => {
    const error = validateOpeningFields(materialized);
    if (error) {
      toast.error(error);
      return;
    }
    setSaving(true);
    try {
      await setOpeningFieldConfig(bidProject.id, { fields: materialized });
      toast.success('唱标字段配置已保存，首位供应商提交投标或开标开始后锁定');
      onChanged();
    } catch (e) {
      toast.error(userFacingMessage(e, '保存失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      {banner && (
        <div className="wb-alert wb-alert--warning mb-3 flex items-center gap-2 text-xs">
          <Lock size={13} /> {banner}
        </div>
      )}

      {/* 工具行：模板库 + 恢复默认 + 保存；readOnly（旧轮只读 2026-12-07）整行收起 */}
      {!readOnly && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => setLibOpen('save')} className="neu-btn-xs gap-1.5">
              <Save size={13} /> 存为模板…
            </button>
            <button type="button" onClick={() => setLibOpen('manage')} className="neu-btn-xs gap-1.5">
              <ScrollText size={13} /> 管理模板库
            </button>
            <button
              type="button"
              onClick={() => setResetConfirmOpen(true)}
              disabled={editLocked || alreadyDefault}
              title={editLocked ? '配置已锁定' : alreadyDefault ? '已是默认配置' : '恢复默认四项'}
              className="neu-btn-xs gap-1.5"
            >
              <RotateCcw size={13} /> 恢复默认
            </button>
          </div>
          <button
            type="button"
            onClick={handleSave}
            disabled={editLocked || saving || !dirty}
            title={editLocked ? '配置已锁定' : !dirty ? '无修改' : undefined}
            className="neu-btn-primary !h-[34px] gap-1.5 !text-xs"
          >
            <Save size={13} /> {saving ? '保存中…' : '保存配置'}
          </button>
        </div>
      )}

      <OpeningFieldEditor fields={fields} onChange={setFields} locked={editLocked} />

      <Modal
        open={resetConfirmOpen}
        onClose={() => setResetConfirmOpen(false)}
        title="恢复默认字段"
        icon={<RotateCcw size={14} />}
        size="sm"
        compact
        footer={
          <>
            <button
              type="button"
              className="neu-btn-soft is-porcelain"
              onClick={() => setResetConfirmOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="neu-btn-primary is-water !h-[38px] !text-xs"
              onClick={() => {
                setResetConfirmOpen(false);
                doReset();
              }}
            >
              确认恢复
            </button>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-[var(--muted-foreground)]">
          恢复为默认 4 项唱标字段（报价、工期、质量承诺、保证金）？现有附加项及自定义显示名将被清空，保存前可放弃。
        </p>
      </Modal>

      <OpeningTemplateLibraryDialog
        open={libOpen !== false}
        intent={libOpen === 'save' ? 'save' : 'manage'}
        onClose={() => setLibOpen(false)}
        projectId={bidProject.id}
        locked={editLocked}
        currentFields={materialized}
        onChanged={onChanged}
      />
    </div>
  );
}
