/**
 * 下拉弹层（SearchSelect）的落位计算——纯函数，组件 toggle 时调用。
 *
 * 竖向：下方放不下且上方够 → 向上弹（既有语义，2026-10-14 起未变）。
 * 横向（2026-12-17 补）：宽度 = max(触发器宽, panelMinWidth)，但按视口封顶；
 * 左缘对齐触发器，右移会越出屏幕时左移收进视口，下限视口左留白——
 * 工具行右对齐的窄触发器（项目管理 排序/筛选）不再把 280px 弹层伸出屏幕外。
 */

/** 视口四边留白（与竖向弹层间距同值） */
const VIEWPORT_MARGIN = 8;

export interface PanelAnchorRect {
  top: number;
  bottom: number;
  left: number;
  width: number;
}

export interface PanelViewport {
  width: number;
  height: number;
}

export function panelRectFor(
  anchor: PanelAnchorRect,
  panelMinWidth: number,
  viewport: PanelViewport,
  popMaxHeight = 260,
): { top: number; left: number; width: number } {
  const flip = anchor.bottom + popMaxHeight + VIEWPORT_MARGIN > viewport.height
    && anchor.top > popMaxHeight + 16;
  const top = flip ? anchor.top - popMaxHeight - VIEWPORT_MARGIN : anchor.bottom + VIEWPORT_MARGIN;
  const width = Math.min(
    Math.max(anchor.width, panelMinWidth),
    viewport.width - VIEWPORT_MARGIN * 2,
  );
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(anchor.left, viewport.width - width - VIEWPORT_MARGIN),
  );
  return { top, left, width };
}
