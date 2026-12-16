'use client';

/**
 * 开标记录模板库弹窗（kind=opening_record）：
 * 列表视图（可视化唱标项摘要 / 应用到项目 / 设为生效 / 删除 / 存为模板）
 * 与同弹窗编辑视图（复用 OpeningFieldEditor，无裸 JSON，保存时保留既有导出列）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, ListChecks, Pencil, ScrollText, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  activateWorkTemplate,
  createWorkTemplate,
  deleteWorkTemplate,
  listWorkTemplates,
  setOpeningFieldConfig,
  updateWorkTemplate,
  type OpeningFieldDef,
  type WorkTemplateRef,
} from '@/lib/api/bid';
import { Modal } from '@/components/workbench';
import { userFacingMessage } from '@water-erp/client';
import {
  materializeOpeningFields,
  openingFieldsSignature,
  summarizeTemplateFields,
  toEditableOpeningFields,
  validateOpeningFields,
  type EditableOpeningField,
} from '@/lib/opening-field-helpers';
import { OpeningFieldEditor } from './opening-field-editor';

type Props = {
  open: boolean;
  /** 打开意图：'save' = 从配置卡「存为模板…」进入，聚焦底部名称输入 */
  intent: 'manage' | 'save';
  onClose: () => void;
  projectId: string;
  /** 项目阶段锁定（OPENING/EVALUATING/ARCHIVED）——仅禁「应用到项目」 */
  locked: boolean;
  /** 配置卡当前已收口字段（含未保存修改）——「存为模板」数据源 */
  currentFields: OpeningFieldDef[];
  /** 应用成功后回调（宿主重新拉取项目配置） */
  onChanged: () => void;
};

type EditState = {
  id: string;
  initialName: string;
  initialSignature: string;
  nameDraft: string;
  fields: EditableOpeningField[];
  saving: boolean;
};

const OPENING_RECORD_KIND = 'opening_record';

export function OpeningTemplateLibraryDialog({
  open,
  intent,
  onClose,
  projectId,
  locked,
  currentFields,
  onChanged,
}: Props) {
  const [templates, setTemplates] = useState<WorkTemplateRef[]>([]);
  const [loading, setLoading] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkTemplateRef | null>(null);
  const [editing, setEditing] = useState<EditState | null>(null);
  const [discardIntent, setDiscardIntent] = useState<null | 'back' | 'close'>(null);
  const [saveName, setSaveName] = useState('');
  const [savingTpl, setSavingTpl] = useState(false);
  const saveNameRef = useRef<HTMLInputElement>(null);

  const editDirty = useMemo(() => {
    if (!editing) return false;
    if (editing.nameDraft.trim() !== editing.initialName) return true;
    return JSON.stringify(materializeOpeningFields(editing.fields)) !== editing.initialSignature;
  }, [editing]);

  const reload = async () => {
    setLoading(true);
    try {
      setTemplates(await listWorkTemplates(OPENING_RECORD_KIND));
    } catch {
      setTemplates([]);
    } finally {
      setLoading(false);
    }
  };

  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗打开加载与意图聚焦 */
  useEffect(() => {
    if (open) {
      setEditing(null);
      setDiscardIntent(null);
      reload();
    }
  }, [open]);

  useEffect(() => {
    if (open && intent === 'save' && !editing) saveNameRef.current?.focus();
  }, [open, intent, editing]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const handleApply = async (t: WorkTemplateRef) => {
    setApplyingId(t.id);
    try {
      await setOpeningFieldConfig(projectId, { fromTemplateId: t.id });
      toast.success(`已应用模板「${t.name}」的唱标字段配置`);
      onChanged();
      onClose();
    } catch (e) {
      toast.error(userFacingMessage(e, '应用失败'));
    } finally {
      setApplyingId(null);
    }
  };

  const handleActivate = async (t: WorkTemplateRef) => {
    setActivatingId(t.id);
    try {
      await activateWorkTemplate(t.id);
      toast.success(`模板「${t.name}」已设为生效，监管导出将按此模板输出`);
      await reload();
    } catch (e) {
      toast.error(userFacingMessage(e, '设置失败'));
    } finally {
      setActivatingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    try {
      await deleteWorkTemplate(target.id);
      setTemplates((prev) => prev.filter((t) => t.id !== target.id));
      toast.success(`已删除模板「${target.name}」`);
    } catch (e) {
      toast.error(userFacingMessage(e, '删除失败'));
    } finally {
      setDeleteTarget(null);
    }
  };

  const startEdit = (t: WorkTemplateRef) => {
    setDiscardIntent(null);
    setEditing({
      id: t.id,
      initialName: t.name.trim(),
      initialSignature: openingFieldsSignature(t.content.fields),
      nameDraft: t.name,
      fields: toEditableOpeningFields(t.content.fields),
      saving: false,
    });
  };

  const requestBackToList = () => {
    if (editing?.saving) return;
    if (editDirty) {
      setDiscardIntent('back');
      return;
    }
    setEditing(null);
  };

  const requestClose = () => {
    if (editing?.saving) return;
    if (editDirty) {
      setDiscardIntent('close');
      return;
    }
    setEditing(null);
    onClose();
  };

  const confirmDiscard = () => {
    const intentToRun = discardIntent;
    setDiscardIntent(null);
    setEditing(null);
    if (intentToRun === 'close') onClose();
  };

  const saveEdit = async () => {
    if (!editing) return;
    const name = editing.nameDraft.trim();
    if (!name) {
      toast.error('模板名称不能为空');
      return;
    }
    const nextFields = materializeOpeningFields(editing.fields);
    const err = validateOpeningFields(nextFields);
    if (err) {
      toast.error(err);
      return;
    }
    const original = templates.find((t) => t.id === editing.id);
    setEditing((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      // 整体替换 content 时展开保留原有 columns 等导出列配置
      await updateWorkTemplate(editing.id, {
        name,
        content: { ...(original?.content ?? {}), fields: nextFields },
      });
      toast.success('模板已保存');
      setEditing(null);
      await reload();
    } catch (e) {
      toast.error(userFacingMessage(e, '保存失败'));
      setEditing((prev) => (prev ? { ...prev, saving: false } : null));
    }
  };

  const handleSaveAsTemplate = async () => {
    const name = saveName.trim();
    if (!name) return;
    const err = validateOpeningFields(currentFields);
    if (err) {
      toast.error(err);
      return;
    }
    setSavingTpl(true);
    try {
      await createWorkTemplate({
        kind: OPENING_RECORD_KIND,
        name,
        content: { fields: currentFields },
      });
      toast.success(`模板「${name}」已保存（共 ${currentFields.length} 项唱标字段）`);
      setSaveName('');
      await reload();
    } catch (e) {
      toast.error(userFacingMessage(e, '保存失败'));
    } finally {
      setSavingTpl(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        onClose={requestClose}
        title={editing ? '编辑唱标模板' : '开标记录模板库'}
        icon={<ScrollText size={14} />}
        size="lg"
        footer={
          editing ? (
            <>
              <button
                type="button"
                onClick={requestBackToList}
                disabled={editing.saving}
                className="neu-btn-soft"
              >
                取消
              </button>
              <button
                type="button"
                onClick={saveEdit}
                disabled={!editing.nameDraft.trim() || editing.saving}
                className="neu-btn-primary is-water !h-[38px] !text-xs"
              >
                {editing.saving ? '保存中…' : '保存模板'}
              </button>
            </>
          ) : undefined
        }
      >
        {editing ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={requestBackToList}
                disabled={editing.saving}
                className="neu-btn-xs gap-1"
              >
                <ArrowLeft size={12} /> 返回模板列表
              </button>
              <span className="text-[11px] text-[var(--muted-foreground)]">
                保存后自动保留模板原有导出列配置
              </span>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold text-[var(--foreground)]">模板名称</span>
              <input
                className="workbench-input !h-[38px] w-full !px-3 !text-xs"
                value={editing.nameDraft}
                maxLength={50}
                placeholder="输入模板名称（同类内唯一）"
                onChange={(e) =>
                  setEditing((prev) => (prev ? { ...prev, nameDraft: e.target.value } : null))
                }
              />
            </label>

            <hr className="wb-section-rule" />

            <OpeningFieldEditor
              fields={editing.fields}
              onChange={(next) =>
                setEditing((prev) => (prev ? { ...prev, fields: next } : null))
              }
              locked={false}
              emptyCustomHint="该模板未配置附加唱标项。"
            />
          </div>
        ) : (
          <>
            <div className="rounded-xl bg-[var(--accent-soft)] px-3.5 py-2.5">
              <p className="text-xs leading-relaxed text-[var(--muted-foreground)]">
                「应用」= 将模板的唱标字段套用到当前项目（开标开始后锁定）；「生效中」模板供监管导出使用，同类同时仅一个生效，生效中不可删除。
              </p>
            </div>

            {loading ? (
              <div className="py-10 text-center text-sm text-[var(--muted-foreground)]">
                加载中…
              </div>
            ) : templates.length === 0 ? (
              <div className="py-6 text-center text-sm text-[var(--muted-foreground)]">
                尚无开标记录模板，可在下方将当前项目的唱标配置存为模板。
              </div>
            ) : (
              <div className="space-y-2">
                {templates.map((t) => {
                  const summary = summarizeTemplateFields(t.content.fields);
                  const hasColumns = !!t.content.columns?.length;
                  return (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--surface)] px-3.5 py-3 shadow-[inset_0_1px_0_oklch(1_0_0_/_0.75)]"
                    >
                      <ListChecks
                        size={16}
                        strokeWidth={1.5}
                        className="shrink-0 text-[var(--accent)]"
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-semibold text-[var(--foreground)]">
                            {t.name}
                          </span>
                          {t.isActive && (
                            <span className="shrink-0 rounded-full bg-[var(--success-soft)] px-2 py-0.5 text-[10px] font-bold text-[var(--success)]">
                              生效中
                            </span>
                          )}
                          {hasColumns && (
                            <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-strong)]">
                              含导出列预设
                            </span>
                          )}
                        </div>

                        {/* 可视化唱标项摘要 */}
                        {summary.hasFields ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded-full bg-[var(--warning-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--warning)]">
                              默认 4 项{summary.statutoryCustomized ? '（已改名）' : ''}
                            </span>
                            {summary.customLabels.length === 0 ? (
                              <span className="text-[11px] text-[var(--muted-foreground)]">
                                报价、工期、质量承诺、保证金
                              </span>
                            ) : (
                              summary.customLabels.map((lbl, idx) => (
                                <span
                                  key={`${lbl}-${idx}`}
                                  className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-strong)]"
                                >
                                  {lbl}
                                </span>
                              ))
                            )}
                          </div>
                        ) : (
                          <p className="text-xs text-[var(--warning)]">
                            未配置唱标字段，暂不可应用（点编辑可补齐）
                          </p>
                        )}

                        <div className="text-[11px] text-[var(--muted-foreground)]">
                          更新于 {new Date(t.updatedAt).toLocaleString('zh-CN')}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleApply(t)}
                          disabled={locked || applyingId === t.id || !summary.hasFields}
                          title={locked ? '配置已锁定' : !summary.hasFields ? '未配置字段' : '应用到此项目'}
                          className="neu-btn-xs"
                        >
                          {applyingId === t.id ? '应用中…' : '应用'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleActivate(t)}
                          disabled={t.isActive || activatingId === t.id}
                          title={t.isActive ? '已是生效模板' : '设为生效'}
                          className="neu-btn-xs"
                        >
                          {activatingId === t.id ? '设置中…' : '设为生效'}
                        </button>
                        <button
                          type="button"
                          onClick={() => startEdit(t)}
                          title="编辑模板"
                          aria-label="编辑模板"
                          className="neu-btn-xs !h-[30px] !w-[30px] justify-center !p-0"
                        >
                          <Pencil size={13} strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(t)}
                          disabled={t.isActive}
                          title={t.isActive ? '生效中不可删' : '删除模板'}
                          aria-label="删除模板"
                          className="neu-btn-xs is-danger !h-[30px] !w-[30px] justify-center !p-0"
                        >
                          <Trash2 size={13} strokeWidth={1.5} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* 底部：将当前唱标配置存为新模板 */}
            <div className="rounded-xl bg-[var(--accent-soft)] px-3.5 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-[var(--foreground)]">
                  将当前唱标配置存为模板：
                </span>
                <input
                  ref={saveNameRef}
                  className="workbench-input !h-[34px] min-w-[180px] flex-1 !px-2.5 !text-xs"
                  placeholder="输入模板名称（同类内唯一）"
                  value={saveName}
                  maxLength={50}
                  onChange={(e) => setSaveName(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      !e.nativeEvent.isComposing &&
                      saveName.trim() &&
                      !savingTpl
                    ) {
                      void handleSaveAsTemplate();
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={handleSaveAsTemplate}
                  disabled={!saveName.trim() || savingTpl}
                  className="neu-btn-xs"
                >
                  {savingTpl ? '保存中…' : '存为模板'}
                </button>
              </div>
              <p className="mt-1.5 text-[11px] text-[var(--muted-foreground)]">
                将当前配置的 {currentFields.length} 项唱标字段（含未保存修改）存为可复用模板，模板名称不可重复。
              </p>
            </div>
          </>
        )}
      </Modal>

      <Modal
        open={!!discardIntent}
        onClose={() => setDiscardIntent(null)}
        title="放弃未保存的修改"
        icon={<AlertTriangle size={14} />}
        size="sm"
        compact
        footer={
          <>
            <button
              type="button"
              onClick={() => setDiscardIntent(null)}
              className="neu-btn-soft is-porcelain"
            >
              继续编辑
            </button>
            <button
              type="button"
              onClick={confirmDiscard}
              className="neu-btn-primary is-water is-danger !h-[38px] !text-xs"
            >
              放弃修改
            </button>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-[var(--muted-foreground)]">
          当前模板有尚未保存的修改，确定放弃并{discardIntent === 'close' ? '关闭弹窗' : '返回模板列表'}吗？
        </p>
      </Modal>

      <Modal
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        title="确认删除模板"
        icon={<Trash2 size={14} />}
        size="sm"
        compact
        footer={
          <>
            <button
              type="button"
              onClick={() => setDeleteTarget(null)}
              className="neu-btn-soft is-porcelain"
            >
              取消
            </button>
            <button
              type="button"
              onClick={handleDelete}
              className="neu-btn-primary is-water is-danger !h-[38px] !text-xs"
            >
              确认删除
            </button>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-[var(--muted-foreground)]">
          确定要删除模板「{deleteTarget?.name}」吗？此操作不可撤销。
        </p>
      </Modal>
    </>
  );
}
