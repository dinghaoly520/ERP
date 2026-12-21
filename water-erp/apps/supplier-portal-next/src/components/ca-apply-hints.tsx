/**
 * 四川CA 在线办证入口的两个提示（2026-12-18 用户裁定）。网址与文案都取自 lib/ca-apply.ts，这里只管画出来。
 *
 * - CaApplyGuide：没绑定时面板里的办理指引——先说为什么，再说怎么办（办证、证书助手下载两个链接），
 *   最后一句说拿到U盾以后做什么。
 * - CaRenewHint：已绑定但证书过期时，黄色框里的一句话加一个链接。
 *
 * 链接都在浏览器新窗口打开，带外链图标；图标对读屏隐藏，链接的名字就是那行字。
 */
import { ExternalLink } from 'lucide-react';
import { APPLY_GUIDE, RENEW_HINT, SCCA_APPLY_URL, SCCA_HELPER_DOWNLOAD_URL } from '@/lib/ca-apply';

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

export function CaApplyGuide() {
  return (
    <div className="ca-carved-box mb-4 rounded-xl px-4 py-3.5" data-testid="ca-apply-guide">
      <div className="text-sm font-semibold text-[var(--ink)]">{APPLY_GUIDE.title}</div>
      <div className="mt-1 text-xs leading-relaxed text-[var(--fg-2)]">{APPLY_GUIDE.lead}</div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <CaExternalLink href={SCCA_APPLY_URL} className="neu-link">{APPLY_GUIDE.applyLabel}</CaExternalLink>
        <CaExternalLink href={SCCA_HELPER_DOWNLOAD_URL} className="neu-link">{APPLY_GUIDE.helperLabel}</CaExternalLink>
      </div>
      <div className="mt-2.5 text-xs leading-relaxed text-[var(--fg-2)]">{APPLY_GUIDE.next}</div>
    </div>
  );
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
