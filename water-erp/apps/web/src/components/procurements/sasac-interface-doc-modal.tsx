"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { BookOpen, Download } from "lucide-react";
import { Modal } from "@/components/workbench";

/** 接口文档阅读窗（2026-12-01「在接口处增加接口文档阅读和下载的按钮」）：
 *  渲染 docs/国资监管数据提取接口说明-V1.0.md 原文（服务端 GET /sasac/interface-doc 下发，admin）；
 *  表格按 neu-table 渲染（文档以表格为主，不用聊天窗的降级转文本）。 */
export function SasacInterfaceDocModal({ open, onClose, markdown, onDownload }: {
  open: boolean;
  onClose: () => void;
  markdown: string;
  onDownload: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      className="!max-w-[860px]"
      icon={<BookOpen size={14} />}
      title={<span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">国资监管数据提取接口说明 V1.0</span>}
      footer={
        <>
          <button type="button" onClick={onDownload} className="neu-btn-soft">
            <Download size={14} />
            下载文档
          </button>
          <button type="button" onClick={onClose} className="neu-btn-primary !h-[38px]">关闭</button>
        </>
      }
    >
      <div className="max-h-[62vh] overflow-y-auto pr-1">
        <DocMarkdown source={markdown} />
      </div>
    </Modal>
  );
}

function DocMarkdown({ source }: { source: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        h1: ({ children }) => <h2 className="mb-3 text-base font-bold tracking-[-0.02em] text-[var(--foreground)]">{children}</h2>,
        h2: ({ children }) => (
          <h3 className="mt-5 mb-2 pt-3 text-sm font-bold text-[var(--foreground)]" style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.16)" }}>{children}</h3>
        ),
        h3: ({ children }) => <h4 className="mt-3 mb-1.5 text-[13px] font-semibold text-[var(--foreground)]">{children}</h4>,
        p: ({ children }) => <p className="mb-2 text-sm leading-relaxed text-[var(--foreground)]">{children}</p>,
        ul: ({ children }) => <ul className="mb-2 ml-4 list-disc space-y-1 text-sm">{children}</ul>,
        ol: ({ children }) => <ol className="mb-2 ml-4 list-decimal space-y-1 text-sm">{children}</ol>,
        li: ({ children }) => <li className="text-sm leading-relaxed">{children}</li>,
        strong: ({ children }) => <strong>{children}</strong>,
        a: ({ href, children }) => (
          <a href={href} className="text-[var(--accent)] underline" target="_blank" rel="noopener noreferrer">{children}</a>
        ),
        hr: () => <div className="my-3" style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.16)" }} />,
        code: ({ className, children }) =>
          className ? (
            <code className="font-mono text-xs">{children}</code>
          ) : (
            <code className="rounded bg-black/5 px-1 py-0.5 font-mono text-xs">{children}</code>
          ),
        pre: ({ children }) => (
          <pre className="mb-3 overflow-x-auto rounded-[10px] bg-[color-mix(in_oklch,var(--foreground)_88%,transparent)] px-3 py-2 text-[color:var(--background)]">{children}</pre>
        ),
        blockquote: ({ children }) => (
          <blockquote className="my-2 border-l-2 border-[rgba(120,160,240,0.25)] pl-3 italic text-[color:var(--muted-foreground)]">{children}</blockquote>
        ),
        table: ({ children }) => (
          <div className="neu-table-card mb-3">
            <div className="overflow-x-auto">
              <table className="neu-table w-full">{children}</table>
            </div>
          </div>
        ),
        th: ({ children }) => <th className="whitespace-nowrap">{children}</th>,
        script: () => null,
        iframe: () => null,
      }}
    >
      {source}
    </ReactMarkdown>
  );
}
