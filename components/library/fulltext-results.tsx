"use client";

import { useTranslations } from "next-intl";
import { FileText, Globe, Search } from "lucide-react";

import { LibraryEmpty } from "@/components/library/primitives";
import { Link } from "@/lib/i18n/navigation";
import type { FulltextSearch, SearchHit } from "@/lib/library/types";
import { cn } from "@/lib/utils";

/**
 * 全文检索结果：按论文分组，每条命中给页码 + 摘要片段。
 *
 * `GET /v1/search/fulltext`（PDF 抽取正文 + 网页快照正文）此前前端从未接入——
 * 库里 39/54 篇有可检索正文，却只能按标题/作者搜。现在搜索框的「正文」模式走它。
 */
export function FulltextResults({
  result,
  query,
}: {
  result: FulltextSearch;
  query: string;
}) {
  const t = useTranslations("library");
  if (result.hits.length === 0) {
    return (
      <LibraryEmpty
        icon={<Search />}
        title={t("fulltextNoResults")}
        description={t("fulltextNoResultsHint", { query })}
        className="border-0"
      />
    );
  }

  // 同一篇论文的命中聚在一起：读起来是「这篇讲了什么」，而不是一串散落的页码
  const groups = new Map<string, { title: string; hits: SearchHit[] }>();
  for (const hit of result.hits) {
    const group = groups.get(hit.paperId);
    if (group) group.hits.push(hit);
    else groups.set(hit.paperId, { title: hit.paperTitle, hits: [hit] });
  }

  return (
    <div>
      <p className="border-b px-4 py-2 text-xs text-muted-foreground">
        {t("fulltextCount", { count: result.hits.length, papers: groups.size })}
        {result.hasMore && <span aria-hidden> · </span>}
        {result.hasMore && t("fulltextMore")}
      </p>
      <ul className="divide-y">
        {[...groups.entries()].map(([paperId, group]) => (
          <li key={paperId} className="px-4 py-3">
            <Link
              href={`/library/papers/${paperId}`}
              className="text-sm font-medium transition-colors hover:underline hover:underline-offset-2"
            >
              {group.title}
            </Link>
            <ul className="mt-1.5 space-y-1.5">
              {group.hits.map((hit, index) => (
                <li key={`${hit.fileId ?? hit.snapshotId ?? index}`} className="flex gap-2">
                  <span className="mt-0.5 inline-flex w-14 shrink-0 items-center gap-1 text-xs tabular-nums text-muted-foreground">
                    {hit.source === "pdf" ? (
                      <>
                        <FileText className="size-3" />
                        {hit.page ? `p.${hit.page}` : t("files")}
                      </>
                    ) : (
                      <>
                        <Globe className="size-3" />
                        {t("web")}
                      </>
                    )}
                  </span>
                  <p className={cn("min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground")}>
                    {hit.snippet}
                  </p>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}
