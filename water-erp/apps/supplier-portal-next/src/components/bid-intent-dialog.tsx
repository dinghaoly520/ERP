"use client";

import { useState } from "react";
import { FileCheck2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { SpDialog, SpButton } from "./ui";
import { bidApi, type BidIntentState } from "@/lib/api/bid";

/** 确认参与意向弹窗（2026-11-12 履约闭环）：红色警示 + 取消窗口说明（列表/详情共用组件）。
 *  确认成功 toast + onConfirmed（带服务端返回的意向状态，调用方就地改按钮，不整页重读）；
 *  失败由 API 层全局 toast（后端的中文说明直接提示）。 */
export function BidIntentDialog({
  open, projectId, projectName, onClose, onConfirmed,
}: {
  open: boolean;
  projectId: string;
  projectName?: string | null;
  onClose: () => void;
  onConfirmed: (state: BidIntentState & { confirmedAt: string }) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function doConfirm() {
    setBusy(true);
    try {
      const r = await bidApi.confirmIntent(projectId);
      toast.success("已确认参与意向");
      onConfirmed(r);
      onClose();
    } catch {
      /* API 层已全局错误 toast（邀请制项目 / 已开标 / 已截标等） */
    } finally {
      setBusy(false);
    }
  }

  return (
    <SpDialog
      open={open}
      onClose={onClose}
      title="确认参与意向"
      subtitle={projectName ?? undefined}
      icon={FileCheck2}
      width={440}
      footer={
        <>
          <SpButton variant="soft" onClick={onClose}>取消</SpButton>
          <SpButton variant="primary" loading={busy} onClick={doConfirm}>确认参与</SpButton>
        </>
      }
    >
      <p className="sp-intent-warn">若多次确认投标意向却未参与，则可能会被移入黑名单。</p>
      <p className="sp-intent-warn">请确认本单位的营业范围是否与该项目匹配，若涉嫌非正常参与或投递标书，将可能被移入黑名单。</p>
      <p className="sp-intent-note">开标前 24 小时前可随时取消参与意向，此后不可取消；确认参与意向后方可投递标书。</p>
    </SpDialog>
  );
}

/** 取消参与意向弹窗（2026-12-09 允许取消、2026-12-11 窗口改为开标前 24 小时）。说清取消后的去向——
 *  截标时间前可以重新确认，已截标就不能了。成功后 toast + onCancelled（带服务端返回的意向状态）。 */
export function BidIntentCancelDialog({
  open, projectId, projectName, deadlinePassed, onClose, onCancelled,
}: {
  open: boolean;
  projectId: string;
  projectName?: string | null;
  /** 投标截止时间已过：取消后不能再重新确认（提示语随之改） */
  deadlinePassed: boolean;
  onClose: () => void;
  onCancelled: (state: BidIntentState) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function doCancel() {
    setBusy(true);
    try {
      const r = await bidApi.cancelIntent(projectId);
      toast.success("已取消参与意向");
      onCancelled(r);
      onClose();
    } catch {
      /* API 层已全局错误 toast（距开标不足 24 小时 / 已开标 / 已投递标书等） */
    } finally {
      setBusy(false);
    }
  }

  return (
    <SpDialog
      open={open}
      onClose={onClose}
      title="取消参与意向"
      subtitle={projectName ?? undefined}
      icon={Undo2}
      width={440}
      footer={
        <>
          <SpButton variant="soft" onClick={onClose}>暂不取消</SpButton>
          <SpButton variant="primary" loading={busy} onClick={doCancel}>确认取消</SpButton>
        </>
      }
    >
      <p className="sp-intent-warn">
        取消后不能投递标书；{deadlinePassed ? "投标截止时间已过，不能再重新确认参与意向。" : "如需继续参与，请在投标截止时间前重新确认参与意向。"}
      </p>
    </SpDialog>
  );
}
