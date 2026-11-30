'use client';

import { useCallback } from 'react';
import { toast } from 'sonner';
import { useTenderReview } from './tender-review-context';
import { createKnowledgeBase, deleteKnowledgeBase, uploadKnowledgeFile, deleteKnowledgeFile, reindexKnowledgeBase, updateKnowledgeBase } from '@/lib/api/knowledge';
import { uploadReviewDocument, executeReview, stopReviewTask, deleteReviewTask, fetchReviewTask } from '@/lib/api/review';

// Re-export the context hook for convenience
export { useTenderReview } from './tender-review-context';

export function useKnowledgeBaseOps() {
  const { refreshKnowledgeBases, selectedKbId, setSelectedKbId } = useTenderReview();

  const create = useCallback(async (name: string, description?: string, isShared?: boolean) => {
    try {
      const kb = await createKnowledgeBase({ name, description, isShared });
      toast.success('知识库创建成功');
      await refreshKnowledgeBases();
      setSelectedKbId(kb.id);
      return kb;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '创建失败';
      toast.error(msg);
      throw err;
    }
  }, [refreshKnowledgeBases, setSelectedKbId]);

  const remove = useCallback(async (id: string) => {
    try {
      await deleteKnowledgeBase(id);
      toast.success('已删除');
      if (selectedKbId === id) {
        setSelectedKbId(null);
      }
      await refreshKnowledgeBases();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '删除失败';
      toast.error(msg);
      throw err;
    }
  }, [refreshKnowledgeBases, selectedKbId, setSelectedKbId]);

  const uploadFile = useCallback(async (kbId: string, file: File, opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal }): Promise<ReturnType<typeof uploadKnowledgeFile> | undefined> => {
    try {
      const row = await uploadKnowledgeFile(kbId, file, opts); // M-1：透传响应行（含 deduplicated 标志）
      await refreshKnowledgeBases();
      return row;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '上传失败';
      toast.error(msg);
      throw err;
    }
  }, [refreshKnowledgeBases]);

  const deleteFile = useCallback(async (kbId: string, fileId: string) => {
    try {
      await deleteKnowledgeFile(kbId, fileId);
      toast.success('文件已删除');
      await refreshKnowledgeBases();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '删除失败';
      toast.error(msg);
      throw err;
    }
  }, [refreshKnowledgeBases]);

  const reindex = useCallback(async (kbId: string) => {
    try {
      // 异步化（2026-11-11）：后端立即 202、后台逐文件重建——大文档嵌入可达小时级，
      // 同步等待会击穿门户代理 120s 时限伪装成失败
      const res = await reindexKnowledgeBase(kbId);
      if (res.alreadyRunning) {
        toast('重新收录已在后台进行中，稍后刷新查看文件标记');
      } else if (res.pendingCount === 0) {
        toast.success('所有文件 AI 都已收录，不用重新收录');
      } else {
        toast.success(`已开始在后台重新收录（共 ${res.pendingCount} 个文件），稍后刷新看「AI 未收录」标记有没有消失`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '重新收录失败';
      toast.error(msg);
      throw err;
    }
  }, []);

  const update = useCallback(async (id: string, data: { name?: string; description?: string; isShared?: boolean; isActive?: boolean }) => {
    try {
      await updateKnowledgeBase(id, data);
      toast.success('已更新');
      await refreshKnowledgeBases();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '更新失败';
      toast.error(msg);
      throw err;
    }
  }, [refreshKnowledgeBases]);

  return {
    create,
    update,
    remove,
    uploadFile,
    deleteFile,
    reindex,
  };
}

export function useReviewOps() {
  const { refreshTasks, selectedKbId } = useTenderReview();

  const uploadDocument = useCallback(async (file: File, opts?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal }) => {
    try {
      const result = await uploadReviewDocument(file, opts);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '上传文档失败';
      toast.error(msg);
      throw err;
    }
  }, []);

  const startReview = useCallback(async (params: {
    knowledgeBaseId: string;
    reviewMode: 'strict' | 'general';
    documentContent: string;
    documentName: string;
    fileId?: string;
  }) => {
    try {
      const result = await executeReview(params);
      toast.success('审查任务已创建');
      await refreshTasks();
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '创建审查任务失败';
      toast.error(msg);
      throw err;
    }
  }, [refreshTasks]);

  const stopTask = useCallback(async (taskId: string) => {
    try {
      await stopReviewTask(taskId);
      toast.success('任务已停止');
      await refreshTasks();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '停止任务失败';
      toast.error(msg);
      throw err;
    }
  }, [refreshTasks]);

  const deleteTask = useCallback(async (taskId: string) => {
    try {
      await deleteReviewTask(taskId);
      toast.success('任务已删除');
      await refreshTasks();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '删除任务失败';
      toast.error(msg);
      throw err;
    }
  }, [refreshTasks]);

  const getTask = useCallback(async (taskId: string) => {
    try {
      return await fetchReviewTask(taskId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '获取任务失败';
      toast.error(msg);
      throw err;
    }
  }, []);

  return {
    uploadDocument,
    startReview,
    stopTask,
    deleteTask,
    getTask,
    selectedKbId,
  };
}

