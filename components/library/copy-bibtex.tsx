"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Check, Copy } from "lucide-react";

import { buttonVariants } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { errorText } from "@/lib/library/errors";
import { cn } from "@/lib/utils";

/**
 * 复制 BibTeX（详情页）：从同源 API 拉取文本再写剪贴板。
 *
 * 为什么不用现成的下载链接做「复制」：下载是浏览器导航行为，拿不到内容；
 * 这里必须读文本。失败时 toast 报错而不是静默保持原按钮——剪贴板权限被拒、
 * 接口 500 都得让用户知道，否则会以为已经复制到别处了。
 *
 * 渲染成原生 `<button data-slot="button">`：页头那一行里既有链接型按钮
 * （`buttonVariants()` 直接套在 `<Link>` / `<a>` 上），混用 `<Button>` 会让
 * Base UI 的 nativeButton 警告与样式来源不一致。
 */
export function CopyBibtexButton({ paperId }: { paperId: string }) {
  const t = useTranslations("library");
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      const response = await fetch(`/api/library/papers/${paperId}/bibtex`, {
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error(`bibtex ${response.status}`);
      const text = await response.text();
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (caught) {
      // 剪贴板不可用 / 网络异常：不伪造成功，但必须出声
      toast.add({ title: errorText(caught, t), type: "error" });
    }
  };

  return (
    <button
      type="button"
      data-slot="button"
      onClick={() => void copy()}
      aria-live="polite"
      className={buttonVariants({ variant: "ghost", size: "xs" })}
    >
      {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
      {copied ? t("copied") : t("copyBibtex")}
    </button>
  );
}

/**
 * 引用键点一下就复制（元数据表里的值）。
 *
 * citekey 是写 LaTeX 时要反复粘贴的一串，复制失败必须出声：静默失败会让人
 * 以为剪贴板里已经有了。
 */
export function CopyCitekeyButton({ citekey }: { citekey: string }) {
  const t = useTranslations("library");
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(citekey);
      setCopied(true);
      toast.add({ title: t("citekeyCopied"), type: "success" });
      window.setTimeout(() => setCopied(false), 1600);
    } catch (caught) {
      toast.add({ title: errorText(caught, t), type: "error" });
    }
  };

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={t("copyCitekey")}
      title={t("copyCitekey")}
      className="group/citekey inline-flex max-w-full items-center gap-1 rounded text-left transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
    >
      <span className="min-w-0 truncate font-mono text-xs">{citekey}</span>
      {copied ? (
        <Check className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      ) : (
        <Copy
          className={cn(
            "size-3 shrink-0 text-muted-foreground/50 transition-colors",
            "group-hover/citekey:text-foreground",
          )}
          aria-hidden
        />
      )}
    </button>
  );
}
