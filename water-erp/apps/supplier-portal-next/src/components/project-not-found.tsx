import { FolderSearch } from "lucide-react";
import { EmptyState, SpButton } from "@/components/ui";

/** 「项目机会」列表的地址：读不到项目时，空态里的按钮把人送到这里 */
export const PROJECT_LIST_HREF = "/bids";

/** 读不到项目、接口又没报错时的空态（读项目的接口对不存在的项目编号回 200、不带数据）。
 *  提交页、项目详情页、开标大厅页共用（禅道 #136 评审遗留，本地票 136b）：此前三处各错各的——
 *  提交页只剩一个「返回项目详情」按钮、内容区空白；详情页把原因说成「网络或服务异常」；
 *  开标大厅页停在「加载中…」。接口没报错，所以不说「加载失败」，也不给「重新加载」。 */
export function ProjectNotFound({ onGoToList }: { onGoToList: () => void }) {
  return (
    <EmptyState icon={FolderSearch} title="项目不存在或已结束" desc="请核对项目编号，或到项目机会中查看可投标的项目">
      <SpButton variant="primary" onClick={onGoToList}>查看项目机会</SpButton>
    </EmptyState>
  );
}
