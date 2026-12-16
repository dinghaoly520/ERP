'use client';

import { useEffect, useState } from 'react';
import { FileSpreadsheet, Save, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  listScoreTemplates,
  applySavedScoreTemplate,
  applyScoreTemplate,
  deleteScoreTemplate,
  type ScoreTemplateRef,
  type BidScoreItem,
} from '@/lib/api/bid';
import { Modal } from '@/components/workbench';
import { userFacingMessage } from '@water-erp/client';

interface Props {
  open: boolean;
  onClose: () => void;
  /** BidProject 应用/删除所需；local 草稿模式（onApplyLocal 存在）不传——标准模板按钮与删除随之隐藏 */
  projectId?: string;
  locked: boolean;
  onChanged: (items: BidScoreItem[]) => void;
  /** local 应用（Task 11 模板库 local 侧）：存在时「应用」改走本回调（草稿合入），不再调 bid API；
   *  维度过滤 props 不传即全量列表（local 无项目维度）。
   *  返回是否成功：仅 true 才关闭弹窗，失败/抛错保持打开（与 live 路径一致） */
  onApplyLocal?: (tpl: ScoreTemplateRef) => Promise<boolean>;
  /** 存为模板入口（2026-12-16 用户裁定：从评分项工具行移入本弹窗顶栏）——live 且有评分项时
   *  由宿主传入（点击打开存为模板弹窗，叠于本弹窗之上）；local 草稿无 BP 语义不传 */
  onSaveTemplate?: () => void;
  /** A-147：当前项目维度（宿主传入，与保存时服务端快照同源）；缺省则不过滤（现状全量） */
  procurementMethod?: string;
  projectCategory?: string;
}

export function TemplateLibraryDialog({
  open, onClose, projectId, locked, onChanged, onApplyLocal, onSaveTemplate, procurementMethod, projectCategory,
}: Props) {
  const [templates, setTemplates] = useState<ScoreTemplateRef[]>([]);
  const [loading, setLoading] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScoreTemplateRef | null>(null);
  const [applyingStandard, setApplyingStandard] = useState(false);
  // 「仅显示通用模板」= 前端本地过滤（后端已放行 通用+当前维度，开关只隐藏带维度的行）
  const [genericOnly, setGenericOnly] = useState(false);

  const reload = async () => {
    setLoading(true);
    try {
      setTemplates(await listScoreTemplates({ procurementMethod, projectCategory }));
    } catch {
      setTemplates([]);
    } finally {
      setLoading(false);
    }
  };

  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗打开加载 / 关闭重置，符合模态惯例 */
  useEffect(() => {
    if (open) reload();
  }, [open, procurementMethod, projectCategory]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const handleApplyStandard = async () => {
    if (!projectId) return;
    setApplyingStandard(true);
    try {
      const updated = await applyScoreTemplate(projectId);
      onChanged(updated);
      toast.success('已应用标准评分模板');
      onClose();
    } catch (e) {
      toast.error(userFacingMessage(e, '应用失败'));
    } finally {
      setApplyingStandard(false);
    }
  };

  const handleApply = async (t: ScoreTemplateRef) => {
    // local 草稿应用：不走 bid API，成败提示（含新增/跳过计数）由宿主回调给出。
    // 失败（返回 false / 抛错）不关弹窗，用户可更换模板重试——与 live 路径出错保持打开同口径
    if (onApplyLocal) {
      setApplyingId(t.id);
      try {
        if (await onApplyLocal(t)) onClose();
      } catch {
        // 错误提示由调用方处理
      } finally {
        setApplyingId(null);
      }
      return;
    }
    if (!projectId) return;
    setApplyingId(t.id);
    try {
      const updated = await applySavedScoreTemplate(projectId, t.id);
      onChanged(updated);
      toast.success(`已应用模板「${t.name}」`);
      onClose();
    } catch (e) {
      toast.error(userFacingMessage(e, '应用失败'));
    } finally {
      setApplyingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    try {
      await deleteScoreTemplate(target.id);
      setTemplates((prev) => prev.filter((t) => t.id !== target.id));
      toast.success('已删除');
    } catch (e) {
      toast.error(userFacingMessage(e, '删除失败'));
    } finally {
      setDeleteTarget(null);
    }
  };

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        size="lg"
        title={
          /* ？帮助气泡（2026-09-27 用户裁定）：合并规则说明自常驻段落收拢至此 */
          <span className="flex items-center gap-1.5">
            评分模板库
            <span className="pm-help-anchor" tabIndex={0}>
              <span className="pm-help-dot" aria-label="模板应用规则说明" role="img">?</span>
              <span className="pm-help-tip" role="tooltip">
                应用按名称合并到{onApplyLocal ? '当前评分标准' : '当前项目'}（已存在的项不重复添加），不会覆盖或删除已有项。
                {procurementMethod || projectCategory ? '列表已按当前项目维度筛选（通用模板始终显示）。' : ''}
              </span>
            </span>
          </span>
        }
      >
        <div className="mb-3 flex items-center justify-between rounded-lg bg-[#f3f7fc] px-3 py-2">
          {/* 存为模板（2026-12-16 用户裁定：入口移入模板库弹窗顶栏）——live 有评分项时宿主传入 */}
          {onSaveTemplate ? (
            <button onClick={onSaveTemplate} className="neu-btn-xs gap-1.5">
              <Save size={13} />存为模板
            </button>
          ) : <span />}
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-[#5a6d8a]">
            <input
              type="checkbox"
              checked={genericOnly}
              onChange={(e) => setGenericOnly(e.target.checked)}
              className="h-3.5 w-3.5 accent-[#064ea2]"
            />
            仅显示通用模板
          </label>
        </div>

        {loading ? (
          <div className="py-10 text-center text-sm text-[#8a96aa]">加载中…</div>
        ) : (
          <div className="space-y-1.5">
            {/* 系统内置标准模板（置顶）——绑定 BidProject 应用，local 草稿模式无 BP 语义不展示 */}
            {!onApplyLocal && (
            <div className="flex items-center gap-3 rounded-lg border border-[#dce6f3] bg-[#f8fbff] px-3 py-2.5">
              <FileSpreadsheet size={16} strokeWidth={1.5} className="shrink-0 text-[#064ea2]" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-[#18243a]">标准评分模板</span>
                  <span className="shrink-0 rounded-full bg-[#f3f7fc] px-2 py-0.5 text-xs font-bold text-[#5a6d8a]">
                    系统内置
                  </span>
                </div>
                <div className="mt-0.5 text-xs text-[#8a96aa]">
                  系统默认 · 资格审查 / 响应性 / 商务 / 技术 / 价格五类标准项
                </div>
              </div>
              <button
                onClick={handleApplyStandard}
                disabled={locked || applyingStandard}
                title={locked ? '评分标准已锁定，无法应用' : '应用到此项目'}
                className="rounded-lg bg-[#064ea2] px-2.5 py-1.5 text-xs font-bold text-white transition hover:bg-[#054280] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {applyingStandard ? '应用中…' : '应用'}
              </button>
            </div>
            )}

            {/* 已保存模板（「仅显示通用」= 本地隐藏带维度行；跨方式复用合法，维度仅提示不硬拦） */}
            {(() => {
              const visible = genericOnly
                ? templates.filter((t) => !t.procurementMethod && !t.projectCategory)
                : templates;
              if (visible.length === 0) {
                return (
                  <div className="py-6 text-center text-sm text-[#8a96aa]">
                    {templates.length === 0
                      ? (onApplyLocal ? '尚无可用模板。' : '尚无保存的模板。可先编制评分项，再点左上角「存为模板」保存为模板。')
                      : '当前筛选下无模板。'}
                  </div>
                );
              }
              return visible.map((t) => {
                const mine = !!t.createdById;
                const generic = !t.procurementMethod && !t.projectCategory;
                return (
                  <div
                    key={t.id}
                    className="flex items-center gap-3 rounded-lg border border-[#edf2f7] bg-white px-3 py-2.5"
                  >
                    <FileSpreadsheet size={16} strokeWidth={1.5} className="shrink-0 text-[#064ea2]" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-[#18243a]">{t.name}</span>
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-bold ${
                            mine ? 'bg-[#e6f0fb] text-[#064ea2]' : 'bg-[#f3f7fc] text-[#5a6d8a]'
                          }`}
                        >
                          {mine ? '我的' : '公共'}
                        </span>
                        {generic ? (
                          <span
                            className="shrink-0 rounded-full bg-[#e8f4ee] px-2 py-0.5 text-xs font-bold text-[#2f7a5e]"
                            title="通用模板：不限采购方式/项目类型，任何项目可用"
                          >
                            通用
                          </span>
                        ) : (
                          <>
                            {t.procurementMethod && (
                              <span
                                className="shrink-0 rounded-full border border-[#dce6f3] bg-[#f0f5fb] px-2 py-0.5 text-xs font-bold text-[#4a6fa5]"
                                title="保存模板时的采购方式"
                              >
                                {t.procurementMethod}
                              </span>
                            )}
                            {t.projectCategory && (
                              <span
                                className="shrink-0 rounded-full border border-[#dce6f3] bg-[#f0f5fb] px-2 py-0.5 text-xs font-bold text-[#4a6fa5]"
                                title="保存模板时的项目类型"
                              >
                                {t.projectCategory}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                      <div className="mt-0.5 text-xs text-[#8a96aa]">
                        {t.createdByName || '—'} · {new Date(t.createdAt).toLocaleString('zh-CN')}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        onClick={() => handleApply(t)}
                        disabled={locked || applyingId === t.id}
                        title={locked ? '评分标准已锁定，无法应用' : '应用到此项目'}
                        className="rounded-lg bg-[#064ea2] px-2.5 py-1.5 text-xs font-bold text-white transition hover:bg-[#054280] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {applyingId === t.id ? '应用中…' : '应用'}
                      </button>
                      {/* 删除走 bid API 且按 BP/归属判权——local 草稿模式无此语义，按钮不展示 */}
                      {!onApplyLocal && (
                        <button
                          onClick={() => setDeleteTarget(t)}
                          title={mine ? '删除模板' : '删除公共模板（仅管理员可成功）'}
                          className="rounded-lg p-1.5 text-[#5a6d8a] transition hover:bg-[#fef2f2] hover:text-[#e74c3c]"
                        >
                          <Trash2 size={14} strokeWidth={1.5} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        )}
      </Modal>

      <Modal
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        title="确认删除"
        size="sm"
        footer={
          <>
            <button onClick={() => setDeleteTarget(null)} className="neu-btn-soft">
              取消
            </button>
            <button
              onClick={handleDelete}
              className="rounded-xl bg-[#e74c3c] px-4 py-2 text-xs font-bold text-white transition hover:bg-[#c0392b]"
            >
              确认删除
            </button>
          </>
        }
      >
        <p className="text-sm text-[#5a6d8a]">
          确定要删除模板「{deleteTarget?.name}」吗？此操作不可撤销。
        </p>
      </Modal>
    </>
  );
}
