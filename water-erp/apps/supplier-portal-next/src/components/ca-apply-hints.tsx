'use client';

/**
 * 四川CA 在线办证入口的两个提示（2026-12-18 用户裁定）。网址与文案都取自 lib/ca-apply.ts，这里只管画出来。
 *
 * - CaApplyGuide：没绑定时面板里的办理指引，默认收起（2026-12-21 用户裁定）——「还没有U盾？」这一行是开关，
 *   点一下展开下面的内容，再点一下收起。展开的内容先说为什么，再说怎么办（办证、证书助手下载两个链接），
 *   最后一句说拿到U盾以后做什么。开关放在面板头的最右侧、用红字（同日再裁定）；检测到已绑定就不出。
 * - CaRenewHint：已绑定但证书过期时，黄色框里的一句话加一个链接。
 *
 * 链接都在浏览器新窗口打开，带外链图标；图标对读屏隐藏，链接的名字就是那行字。
 */
import { useState } from 'react';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { APPLY_GUIDE, RENEW_HINT, SCCA_APPLY_URL, SCCA_HELPER_DOWNLOAD_URL } from '@/lib/ca-apply';

/**
 * 办理指引的开关与展开的内容：开关用 aria-controls 指向内容，内容用 aria-labelledby 指回开关。
 * 两样直接排在面板头的弹性容器里（外面不另包一层），面板头要会换行——开关吃掉标题右边的空隙、靠到最右侧，
 * 放不下时自己换到下一行；内容恒占满一行，排在面板头下面
 */
const GUIDE_TOGGLE_ID = 'ca-apply-guide-toggle';
const GUIDE_BODY_ID = 'ca-apply-guide-body';
/**
 * 开关的类名：门户的红（与面板里报错的字是同一个红）；悬停加下划线，按下红更深；键盘焦点的环画在字的外面。
 * 高度凑到 28 像素，与面板头的图标井一样高
 */
const GUIDE_TOGGLE_CLASS = [
  'ml-auto flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 -mr-1.5',
  'text-sm font-semibold text-[var(--danger)]',
  'hover:underline hover:underline-offset-4',
  'active:text-[color:color-mix(in_oklch,var(--danger)_80%,black)]',
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:color-mix(in_oklch,var(--danger)_55%,transparent)]',
].join(' ');

/**
 * 去四川CA 网厅的链接：新窗口打开，不带门户页面的引用；文字后面跟外链图标，排在同一行。
 * 文字单独包一层——要画在文字上的样式（如下划线）用 textClassName 给。
 */
function CaExternalLink({ href, className, textClassName, children }: { href: string; className: string; textClassName?: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
      <span className={textClassName}>{children}</span>
      <ExternalLink size={13} strokeWidth={1.9} aria-hidden="true" />
    </a>
  );
}

/**
 * 只管画：收起时只有开关，展开时后面跟着内容。调用方给什么状态就画什么，这里不留状态。
 * 收起时内容留在页面里、只是不显示——开关与内容始终互相指得着（读屏），链接也就不进 Tab 的顺序。
 */
export function CaApplyGuideView({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <>
      <button id={GUIDE_TOGGLE_ID} type="button" className={GUIDE_TOGGLE_CLASS} aria-expanded={open} aria-controls={GUIDE_BODY_ID} onClick={onToggle} data-testid="ca-apply-guide-toggle">
        <span>{APPLY_GUIDE.title}</span>
        <ChevronRight
          size={14}
          strokeWidth={1.9}
          aria-hidden="true"
          className={`transition-transform duration-200 motion-reduce:transition-none${open ? ' rotate-90' : ''}`}
        />
      </button>
      <div id={GUIDE_BODY_ID} role="region" aria-labelledby={GUIDE_TOGGLE_ID} hidden={!open} className="ca-carved-box basis-full rounded-xl px-4 py-3.5" data-testid="ca-apply-guide-body">
        <div className="text-xs leading-relaxed text-[var(--fg-2)]">{APPLY_GUIDE.lead}</div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <CaExternalLink href={SCCA_APPLY_URL} className="neu-link">{APPLY_GUIDE.applyLabel}</CaExternalLink>
          <CaExternalLink href={SCCA_HELPER_DOWNLOAD_URL} className="neu-link">{APPLY_GUIDE.helperLabel}</CaExternalLink>
        </div>
        <div className="mt-2.5 text-xs leading-relaxed text-[var(--fg-2)]">{APPLY_GUIDE.next}</div>
      </div>
    </>
  );
}

/** 带状态的外壳：默认收起，点一下取反。展开还是收起只记在这一次显示里，不存到浏览器。 */
export function CaApplyGuide() {
  const [open, setOpen] = useState(false);
  return <CaApplyGuideView open={open} onToggle={() => setOpen((v) => !v)} />;
}

export function CaRenewHint() {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-relaxed text-[var(--fg-2)]" data-testid="ca-renew-hint">
      <span>{RENEW_HINT.text}</span>
      {/* 这个门户的样式环境（2026-12-21 走查实测）：基础层把图标设成块级，链接做成行内弹性盒图标才不掉到文字的下一行；
          不分层的 a 规则把链接的颜色与下划线都清掉了，压得分层里的颜色、下划线工具类不生效——这几样带 ! 才生效 */}
      <CaExternalLink href={SCCA_APPLY_URL} className="inline-flex items-center gap-1 font-semibold !text-[var(--brand)] hover:!text-[var(--brand-deep)]" textClassName="!underline underline-offset-2">
        {RENEW_HINT.linkLabel}
      </CaExternalLink>
    </div>
  );
}
