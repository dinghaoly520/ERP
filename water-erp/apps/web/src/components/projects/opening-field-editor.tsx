'use client';

/**
 * 唱标字段可视化编辑器（:3005 主卡片与模板库弹窗共用）。
 * 上半区：法定 4 项（报价 / 工期 / 质量承诺 / 保证金）紧凑摘要 + 按需折叠改名；
 * 下半区：自定义唱标项行卡（名称 / 填写方式 / 必填 / 标签式下拉选项 / 排序删除）+ 常用项一键快添。
 * 界面彻底隐藏内部键，新增字段自动生成稳定编号且改名不变。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Lock,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { OpeningFieldType, StatutoryOpeningKey } from '@/lib/api/bid';
import { NeuSelect } from '@/components/workbench';
import {
  OPENING_FIELD_PRESETS,
  STATUTORY_DEFAULT_LABELS,
  addBlankCustomField,
  addPresetField,
  appendOptionTokens,
  changeCustomFieldType,
  hasCustomizedStatutoryLabels,
  isStatutoryKey,
  type EditableOpeningField,
} from '@/lib/opening-field-helpers';

type Props = {
  fields: EditableOpeningField[];
  onChange: (next: EditableOpeningField[]) => void;
  locked: boolean;
  /** 锁定/只读且无自定义项时的提示文案 */
  emptyCustomHint?: string;
};

const TYPE_OPTIONS: { value: OpeningFieldType; label: string }[] = [
  { value: 'text', label: '文本' },
  { value: 'number', label: '数字' },
  { value: 'select', label: '下拉选择' },
];

export function OpeningFieldEditor({
  fields,
  onChange,
  locked,
  emptyCustomHint = '本项目未配置附加唱标项。',
}: Props) {
  const [renameOpen, setRenameOpen] = useState(false);
  const pendingFocusKeyRef = useRef<string | null>(null);
  const nameInputRefs = useRef<Map<string, HTMLInputElement>>(new Map());

  const statutoryFields = useMemo(() => fields.filter((f) => isStatutoryKey(f.key)), [fields]);
  const extraFields = useMemo(() => fields.filter((f) => !isStatutoryKey(f.key)), [fields]);
  const statutoryCustomized = useMemo(() => hasCustomizedStatutoryLabels(fields), [fields]);
  const existingLabels = useMemo(
    () => new Set(fields.map((f) => f.label.trim()).filter(Boolean)),
    [fields],
  );

  useEffect(() => {
    const focusKey = pendingFocusKeyRef.current;
    if (!focusKey) return;
    const el = nameInputRefs.current.get(focusKey);
    if (el) {
      el.focus();
      pendingFocusKeyRef.current = null;
    }
  }, [fields]);

  const updateByKey = (key: string, patch: Partial<EditableOpeningField>) => {
    onChange(fields.map((f) => (f.key === key ? { ...f, ...patch } : f)));
  };

  const restoreStatutoryLabels = () => {
    onChange(
      fields.map((f) =>
        isStatutoryKey(f.key) ? { ...f, label: STATUTORY_DEFAULT_LABELS[f.key] } : f,
      ),
    );
  };

  const moveExtra = (extraIndex: number, dir: -1 | 1) => {
    const target = extraIndex + dir;
    if (target < 0 || target >= extraFields.length) return;
    const nextExtra = [...extraFields];
    [nextExtra[extraIndex], nextExtra[target]] = [nextExtra[target], nextExtra[extraIndex]];
    onChange([...statutoryFields, ...nextExtra]);
  };

  const removeCustom = (key: string) => {
    onChange(fields.filter((f) => f.key !== key));
  };

  const handleAddBlank = () => {
    const next = addBlankCustomField(fields);
    const added = next[next.length - 1];
    if (added) pendingFocusKeyRef.current = added.key;
    onChange(next);
  };

  const handleCommitOption = (field: EditableOpeningField) => {
    const raw = field.pendingOption ?? '';
    if (!raw.trim()) {
      if (raw) updateByKey(field.key, { pendingOption: '' });
      return;
    }
    const { options, added, duplicates } = appendOptionTokens(field.options, raw);
    if (duplicates.length > 0 && added === 0) {
      toast.info(`选项「${duplicates[0]}」已存在`);
    } else if (duplicates.length > 0) {
      toast.info(`已跳过重复选项：${duplicates.join('、')}`);
    }
    updateByKey(field.key, { options, pendingOption: '' });
  };

  const handleRemoveOption = (field: EditableOpeningField, opt: string) => {
    updateByKey(field.key, { options: (field.options ?? []).filter((o) => o !== opt) });
  };

  return (
    <div className="space-y-4">
      {/* 上半区：默认必唱项（法定 4 项紧凑摘要 + 按需折叠改名） */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-[var(--foreground)]">默认必唱项</span>
            <span className="pm-help-anchor" tabIndex={0}>
              <span className="pm-help-dot" aria-label="默认必唱项说明" role="img">?</span>
              <span className="pm-help-tip !w-max whitespace-nowrap" role="tooltip">
                系统固定，不可删除
              </span>
            </span>
            {statutoryCustomized && (
              <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent-strong)]">
                已自定义显示名
              </span>
            )}
          </div>
          {!locked && (
            <button
              type="button"
              onClick={() => setRenameOpen((v) => !v)}
              className="neu-btn-xs gap-1"
            >
              {renameOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              {renameOpen ? '收起改名' : '调整显示名'}
            </button>
          )}
        </div>

        {/* 四联紧凑标签块 */}
        <div className="flex flex-wrap gap-2">
          {statutoryFields.map((f) => {
            const modeText = f.key === 'bondStatus' ? '下拉选择' : '自动提取';
            return (
              <div
                key={f.key}
                className="inline-flex items-center gap-2 rounded-xl bg-[var(--surface)] px-3 py-2 shadow-[inset_0_1px_0_oklch(1_0_0_/_0.75)]"
              >
                <Lock size={12} strokeWidth={1.75} className="shrink-0 text-[var(--warning)]" />
                <span className="text-xs font-semibold text-[var(--foreground)]">
                  {f.label.trim() || STATUTORY_DEFAULT_LABELS[f.key as StatutoryOpeningKey]}
                </span>
                <span className="text-[10px] text-[var(--muted-foreground)]">{modeText}</span>
              </div>
            );
          })}
        </div>

        {/* 折叠改名区（仅未锁定时展开） */}
        {!locked && renameOpen && (
          <div className="space-y-2.5 rounded-xl bg-[var(--surface)] px-3.5 py-3 shadow-[inset_0_1px_0_oklch(1_0_0_/_0.75)]">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {statutoryFields.map((f) => {
                const defaultName = STATUTORY_DEFAULT_LABELS[f.key as StatutoryOpeningKey];
                return (
                  <label key={f.key} className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-[var(--muted-foreground)]">
                      默认「{defaultName}」的显示名称
                    </span>
                    <input
                      className="workbench-input !h-[38px] !px-3 !text-xs"
                      value={f.label}
                      maxLength={20}
                      placeholder={defaultName}
                      onChange={(e) => updateByKey(f.key, { label: e.target.value })}
                    />
                  </label>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <p className="text-[11px] leading-relaxed text-[var(--muted-foreground)]">
                自定义名称仅用于开标大厅录入与唱标表展示，供应商门户此四列保持标准名称。
              </p>
              {statutoryCustomized && (
                <button
                  type="button"
                  onClick={restoreStatutoryLabels}
                  className="neu-btn-xs gap-1"
                >
                  <RotateCcw size={11} /> 还原默认名称
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <hr className="wb-section-rule" />

      {/* 下半区：附加唱标项（自定义项） */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-[var(--foreground)]">附加唱标项</span>
            <span className="pm-help-anchor" tabIndex={0}>
              <span className="pm-help-dot" aria-label="附加唱标项说明" role="img">?</span>
              <span className="pm-help-tip !w-max whitespace-nowrap" role="tooltip">
                供应商投递时填写并加密提交，开标解密后自动唱标
              </span>
            </span>
          </div>
          {extraFields.length > 0 && (
            <span className="text-[11px] font-medium tabular-nums text-[var(--muted-foreground)]">
              共 {extraFields.length} 项
            </span>
          )}
        </div>

        {extraFields.length === 0 ? (
          locked ? (
            <div className="rounded-xl bg-[var(--surface)] px-3.5 py-3 text-xs leading-relaxed text-[var(--muted-foreground)] shadow-[inset_0_1px_0_oklch(1_0_0_/_0.65)]">
              {emptyCustomHint}
            </div>
          ) : null
        ) : (
          <div className="space-y-2">
            {extraFields.map((f, idx) => {
              const options = f.options ?? [];
              const pending = f.pendingOption ?? '';
              return (
                <div
                  key={f.key}
                  className="rounded-xl bg-[var(--surface)] px-3 py-2.5 shadow-[inset_0_1px_0_oklch(1_0_0_/_0.75)]"
                >
                  {/* 主行：序号 + 38px 名称框 + 38px 下拉 + 必填 + 操作 */}
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[11px] font-bold tabular-nums text-[var(--accent-strong)]">
                      {idx + 1}
                    </span>
                    <input
                      ref={(el) => {
                        if (el) nameInputRefs.current.set(f.key, el);
                        else nameInputRefs.current.delete(f.key);
                      }}
                      className="workbench-input !h-[38px] min-w-[160px] flex-1 !px-3 !text-xs"
                      value={f.label}
                      maxLength={20}
                      placeholder="输入唱标项名称，如：项目经理"
                      disabled={locked}
                      onChange={(e) => updateByKey(f.key, { label: e.target.value })}
                    />
                    <NeuSelect
                      className="w-[116px]"
                      panelMinWidth={132}
                      value={f.type}
                      disabled={locked}
                      aria-label="填写方式"
                      onChange={(e) => {
                        const nextType = e.target.value as OpeningFieldType;
                        onChange(
                          fields.map((item) =>
                            item.key === f.key ? changeCustomFieldType(item, nextType) : item,
                          ),
                        );
                      }}
                    >
                      {TYPE_OPTIONS.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                    </NeuSelect>
                    <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 px-1 text-xs text-[var(--foreground)] select-none">
                      <input
                        type="checkbox"
                        className="neu-checkbox"
                        checked={!!f.required}
                        disabled={locked}
                        onChange={(e) => updateByKey(f.key, { required: e.target.checked })}
                      />
                      <span>必填</span>
                    </label>
                    {!locked && (
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          className="neu-btn-xs !h-[30px] !w-[30px] justify-center !p-0"
                          title="上移"
                          aria-label="上移"
                          disabled={idx === 0}
                          onClick={() => moveExtra(idx, -1)}
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          type="button"
                          className="neu-btn-xs !h-[30px] !w-[30px] justify-center !p-0"
                          title="下移"
                          aria-label="下移"
                          disabled={idx === extraFields.length - 1}
                          onClick={() => moveExtra(idx, 1)}
                        >
                          <ArrowDown size={13} />
                        </button>
                        <button
                          type="button"
                          className="neu-btn-xs is-danger !h-[30px] !w-[30px] justify-center !p-0"
                          title="删除"
                          aria-label="删除"
                          onClick={() => removeCustom(f.key)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* 下拉可选项编辑行（仅 type=select 展开） */}
                  {f.type === 'select' && (
                    <div className="mt-2.5 space-y-1.5 sm:pl-8">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-[var(--muted-foreground)]">
                          可选项：
                        </span>
                        {options.map((opt) => (
                          <span key={opt} className="neu-tag is-on !cursor-default">
                            <span>{opt}</span>
                            {!locked && (
                              <button
                                type="button"
                                className="neu-tag__x"
                                title="移除选项"
                                aria-label={`移除选项 ${opt}`}
                                onClick={() => handleRemoveOption(f, opt)}
                              >
                                <X size={11} />
                              </button>
                            )}
                          </span>
                        ))}
                        {!locked && (
                          <div className="flex min-w-[200px] flex-1 items-center gap-1.5">
                            <input
                              className="workbench-input !h-[30px] min-w-[140px] flex-1 !px-2.5 !text-xs"
                              value={pending}
                              placeholder="输入选项后按回车"
                              onChange={(e) => updateByKey(f.key, { pendingOption: e.target.value })}
                              onBlur={() => handleCommitOption(f)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  handleCommitOption(f);
                                } else if (e.key === 'Backspace' && !pending && options.length > 0) {
                                  handleRemoveOption(f, options[options.length - 1]);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="neu-btn-xs shrink-0"
                              disabled={!pending.trim()}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => handleCommitOption(f)}
                            >
                              添加
                            </button>
                          </div>
                        )}
                      </div>
                      {!locked && options.length === 0 && !pending.trim() && (
                        <p className="text-[11px] text-[var(--warning)]">
                          请至少添加 1 个可选项（支持逗号一次输入多项）
                        </p>
                      )}
                      {locked && options.length === 0 && (
                        <p className="text-[11px] text-[var(--muted-foreground)]">未配置可选项</p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 快捷预设胶囊 + 添加自定义项同行展示（仅未锁定态） */}
        {!locked && (
          <div className="flex flex-wrap items-center gap-2">
            {OPENING_FIELD_PRESETS.map((preset) => {
              const added = existingLabels.has(preset.label);
              return (
                <button
                  key={preset.preferredKey}
                  type="button"
                  disabled={added}
                  onClick={() => onChange(addPresetField(fields, preset))}
                  className={`neu-tag ${added ? 'opacity-60 !cursor-not-allowed' : ''}`}
                >
                  {added ? <Check size={11} /> : <Plus size={11} />}
                  <span>{preset.label}</span>
                </button>
              );
            })}
            <button type="button" onClick={handleAddBlank} className="neu-btn-xs is-info gap-1">
              <Plus size={12} /> 添加自定义项
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
