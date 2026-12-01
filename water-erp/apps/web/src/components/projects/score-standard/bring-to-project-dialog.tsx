'use client';

import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { toast } from 'sonner';
import type { ScoringStandardSnapshot } from '@water-erp/shared';
import {
  batchCreateScorePoints,
  createScoreItem,
  deleteScoreItem,
  ensureBidProject,
  listScoreItems,
} from '@/lib/api/bid';
import { fetchProjectManagementList } from '@/lib/api/project-management';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { Modal, NeuSelect } from '@/components/workbench';
import { userFacingMessage } from '@water-erp/client';

type ConflictMode = 'merge' | 'overwrite' | 'skip';

const CONFLICT_MODES: ReadonlyArray<{ value: ConflictMode; label: string }> = [
  { value: 'merge', label: '合并——同名项跳过，其余照单新增' },
  { value: 'overwrite', label: '覆盖——清空后按当前标准重建' },
  { value: 'skip', label: '跳过——不做改动' },
];

/** 全局台「带入项目」（一体化 spec §3.3）：选 PMI → （该项目已有标准时）合并/覆盖/跳过
 *  三选 → 按 PMI 解析 BidProject 后落库（ensureBidProject 幂等，建态 DOWNLOAD 未锁定可写）。
 *  覆盖=先删后建；合并=按落库前实时清单的同名集跳过、其余新建；跳过=不动。
 *  完整性校验由 03 完成闸兜底，不完整项编辑器内标红提示。 */
export function BringToProjectDialog({
  snapshot,
  onDone,
  onClose,
}: {
  snapshot: ScoringStandardSnapshot;
  onDone: () => void;
  onClose: () => void;
}) {
  const [projects, setProjects] = useState<ProjectManagementItem[] | null>(null);
  const [projectId, setProjectId] = useState('');
  // 选中项目时探测到的已有项数（null=未探测/探测中）；仅用于展示三选，落库前以实时清单为准
  const [existingCount, setExistingCount] = useState<number | null>(null);
  const [mode, setMode] = useState<ConflictMode>('merge');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await fetchProjectManagementList('ACTIVE');
        if (!cancelled) setProjects(list);
      } catch {
        if (!cancelled) {
          toast.error('加载项目列表失败');
          setProjects([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const checkExisting = async (pid: string) => {
    setProjectId(pid);
    setExistingCount(null);
    if (!pid) return;
    try {
      const bp = await ensureBidProject(pid);
      const items = await listScoreItems(bp.id);
      setExistingCount(items.length);
    } catch (e) {
      toast.error(userFacingMessage(e, '读取项目评分标准失败'));
    }
  };

  const confirm = async () => {
    if (!projectId || !projects) return;
    setBusy(true);
    try {
      const bp = await ensureBidProject(projectId);
      const current = await listScoreItems(bp.id);
      if (current.length > 0) {
        if (mode === 'skip') {
          onClose();
          return;
        }
        if (mode === 'overwrite') {
          for (const it of current) await deleteScoreItem(bp.id, it.id);
        }
      }
      // 合并：同名项跳过（@@unique([projectId, name]) 兜底，不靠后端 409 中断整批）
      const existingNames = new Set(current.map((it) => it.name.trim()));
      let written = 0;
      let skipped = 0;
      for (const it of snapshot.items) {
        if (mode === 'merge' && existingNames.has(it.name.trim())) {
          skipped++;
          continue;
        }
        const created = await createScoreItem(bp.id, {
          category: it.category,
          name: it.name,
          maxScore: it.maxScore,
          scoringCriteria: it.scoringCriteria,
          evidenceHint: it.evidenceHint,
        });
        if (it.points?.length) {
          await batchCreateScorePoints(
            bp.id,
            created.id,
            it.points.map((p) => ({
              name: p.name,
              fullScore: p.fullScore,
              evidenceHint: p.evidenceHint,
              objective: p.objective !== false,
            })),
          );
        }
        written++;
      }
      toast.success(
        mode === 'overwrite' && current.length > 0
          ? `已覆盖项目评分标准（写入 ${written} 项）`
          : skipped > 0
            ? `已带入项目评分标准（新增 ${written} 项，同名跳过 ${skipped} 项）`
            : `已带入项目评分标准（写入 ${written} 项）`,
      );
      onDone();
      onClose();
    } catch (e) {
      toast.error(userFacingMessage(e, '带入失败，请重试'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      icon={<FolderOpen size={14} />}
      title="带入项目"
      description={`将当前编辑的 ${snapshot.items.length} 项评分标准写入所选项目，进入项目后仍可继续调整。`}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          <button onClick={onClose} className="neu-btn-soft !text-xs">
            取消
          </button>
          <button
            onClick={confirm}
            disabled={!projectId || busy || projects === null}
            className="neu-btn-primary !h-[38px] !text-xs"
          >
            {busy ? '写入中…' : '写入该项目'}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <div>
          <p className="mb-1 text-xs font-semibold text-[var(--muted-foreground)]">选择采购项目</p>
          <NeuSelect value={projectId} onChange={(e) => void checkExisting(e.target.value)} className="w-full">
            <option value="">请选择项目</option>
            {(projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </NeuSelect>
          {projects === null && (
            <p className="mt-1 text-[11px] text-[var(--muted-foreground)]">正在加载项目列表…</p>
          )}
        </div>
        {existingCount !== null && existingCount > 0 && (
          <div className="rounded-xl bg-[oklch(0.985_0.003_265)] px-3 py-2 text-xs leading-relaxed text-[var(--muted-foreground)]">
            该项目已有 {existingCount} 项评分标准。请选择处理方式：
            <div className="mt-2 space-y-1">
              {CONFLICT_MODES.map(({ value, label }) => (
                <label key={value} className="flex items-center gap-2 text-[var(--foreground)]">
                  <input
                    type="radio"
                    name="bring-to-project-mode"
                    className="neu-checkbox"
                    checked={mode === value}
                    onChange={() => setMode(value)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>
        )}
        {projects !== null && projects.length === 0 && (
          <p className="text-xs text-[var(--muted-foreground)]">暂无可选项目——请先在项目管理中立项。</p>
        )}
      </div>
    </Modal>
  );
}
