"use client";

import { useRef } from "react";
import { useTranslations } from "next-intl";
import {
  ChevronDown,
  ChevronUp,
  CloudOff,
  Images,
  ListTree,
  Loader2,
  MessageSquareText,
  Search,
  X,
} from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";

import { LibraryEmpty, LibraryError, TableSkeleton } from "@/components/library/primitives";
import { buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorDetail, errorText } from "@/lib/library/errors";
import type { Annotation, FulltextSearch } from "@/lib/library/types";
import { cn } from "@/lib/utils";
import { isImeComposing } from "@/lib/utils/ime";

import { annotationBar } from "./annotation-colors";
import type { PageDims } from "./pdfjs";
import { Thumbnails } from "./thumbnails";

export type PanelTab = "thumbnails" | "toc" | "annotations" | "search";

/** `GET /v1/files/{id}/outline`：PDF 书签。没有书签时 `sections` 为空数组。 */
export interface OutlineSection {
  level: number;
  title: string;
  page: number;
}
export interface FileOutline {
  fileId: string;
  pageCount: number | null;
  sections: OutlineSection[];
}

export interface ReaderSearchState {
  query: string;
  onQueryChange: (value: string) => void;
  onSubmit: () => void;
  searching: boolean;
  searched: boolean;
  error: unknown;
  hits: FulltextSearch["hits"];
  /** 客户端在 PDF 文本里数出来的匹配总数（0 = 没有） */
  matchCount: number;
  /** 当前是第几处匹配（从 0 起；-1 = 没有） */
  activeIndex: number;
  onStep: (delta: 1 | -1) => void;
  onSelectHit: (hit: FulltextSearch["hits"][number]) => void;
}

interface ReaderPanelProps {
  tab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  /** 窄屏抽屉的关闭按钮 */
  onClose: () => void;
  pdf: PDFDocumentProxy | null;
  pageDims: PageDims[];
  currentPage: number;
  onGoToPage: (page: number) => void;
  outline: FileOutline | null;
  outlineLoading: boolean;
  outlineError: unknown;
  onRetryOutline: () => void;
  annotations: Annotation[];
  annotationsLoading: boolean;
  annotationsError: unknown;
  activeAnnotationId: string | null;
  onSelectAnnotation: (annotation: Annotation) => void;
  search: ReaderSearchState;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  /** 抽屉里点条目后要收起抽屉 */
  onNavigate?: () => void;
}

const iconButton = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "text-muted-foreground hover:text-foreground",
);

/** 阅读器右栏：缩略图 / 目录 / 批注 / 搜索。桌面常驻，窄屏是覆盖抽屉。 */
export function ReaderPanel({
  tab,
  onTabChange,
  onClose,
  pdf,
  pageDims,
  currentPage,
  onGoToPage,
  outline,
  outlineLoading,
  outlineError,
  onRetryOutline,
  annotations,
  annotationsLoading,
  annotationsError,
  activeAnnotationId,
  onSelectAnnotation,
  search,
  searchInputRef,
  onNavigate,
}: ReaderPanelProps) {
  const t = useTranslations("library");
  const listRef = useRef<HTMLDivElement>(null);

  const go = (page: number) => {
    onGoToPage(page);
    onNavigate?.();
  };

  const tabs = [
    { id: "thumbnails", label: t("readerThumbnails"), icon: Images },
    { id: "toc", label: t("readerToc"), icon: ListTree },
    { id: "annotations", label: t("annotations"), icon: MessageSquareText, count: annotations.length },
    { id: "search", label: t("search"), icon: Search },
  ] as const;

  return (
    <>
      <div className="flex items-stretch border-b text-xs" role="tablist">
        {tabs.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => onTabChange(item.id)}
              title={item.label}
              className={cn(
                "-mb-px flex flex-1 items-center justify-center gap-1 border-b-2 px-1 py-2.5 transition-colors",
                tab === item.id
                  ? "border-foreground font-medium text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon className="size-3.5" />
              <span className="truncate">{item.label}</span>
              {"count" in item && item.count > 0 && (
                <span className="tabular-nums text-muted-foreground">{item.count}</span>
              )}
            </button>
          );
        })}
        <button
          type="button"
          onClick={onClose}
          aria-label={t("close")}
          className="px-2 text-muted-foreground transition-colors hover:text-foreground md:hidden"
        >
          <X className="size-4" />
        </button>
      </div>

      {tab === "search" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center gap-1.5 border-b p-2">
            <Input
              ref={searchInputRef}
              value={search.query}
              onChange={(event) => search.onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                // 中文检索词很常见：组字中按 Enter 是选候选词，不是发起搜索
                if (isImeComposing(event.nativeEvent)) return;
                if (event.key === "Enter") {
                  if (search.searched && search.matchCount > 0) search.onStep(event.shiftKey ? -1 : 1);
                  else search.onSubmit();
                }
              }}
              placeholder={t("searchInPdf")}
              aria-label={t("searchInPdf")}
              className="h-8 text-sm"
            />
            <button
              type="button"
              data-slot="button"
              onClick={search.onSubmit}
              disabled={search.searching}
              aria-label={t("search")}
              title={t("search")}
              className={iconButton}
            >
              {search.searching ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Search className="size-4" />
              )}
            </button>
          </div>
          {search.matchCount > 0 && (
            <div className="flex items-center justify-between gap-2 border-b px-2 py-1.5">
              <span className="text-xs tabular-nums text-muted-foreground">
                {t("readerMatchCounter", {
                  current: search.activeIndex + 1,
                  total: search.matchCount,
                })}
              </span>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  data-slot="button"
                  onClick={() => search.onStep(-1)}
                  aria-label={t("readerSearchPrev")}
                  title={t("readerSearchPrev")}
                  className={iconButton}
                >
                  <ChevronUp className="size-4" />
                </button>
                <button
                  type="button"
                  data-slot="button"
                  onClick={() => search.onStep(1)}
                  aria-label={t("readerSearchNext")}
                  title={t("readerSearchNext")}
                  className={iconButton}
                >
                  <ChevronDown className="size-4" />
                </button>
              </div>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {search.searching ? (
              <TableSkeleton rows={3} />
            ) : search.error ? (
              <div role="alert">
                <LibraryError
                  icon={<CloudOff />}
                  title={t("readerSearchFailed")}
                  description={errorText(search.error, t)}
                  detail={errorDetail(search.error)}
                />
              </div>
            ) : !search.searched ? (
              <p className="p-1 text-xs text-muted-foreground">{t("readerSearchHint")}</p>
            ) : search.hits.length === 0 && search.matchCount === 0 ? (
              <p className="p-1 text-xs text-muted-foreground">{t("noSearchResults")}</p>
            ) : (
              <>
                {/* 页内匹配靠上面的计数与箭头逐条看；这里只列后端给的带上下文片段 */}
                {search.hits.length > 0 && (
                  <p className="px-2 py-1 text-xs tabular-nums text-muted-foreground">
                    {t("readerSearchHits", { count: search.hits.length })}
                  </p>
                )}
                {search.hits.map((hit, index) => (
                  <button
                    key={`${hit.page}-${index}`}
                    type="button"
                    onClick={() => {
                      search.onSelectHit(hit);
                      onNavigate?.();
                    }}
                    className="mb-1 w-full rounded-lg px-2 py-2 text-left text-xs transition-colors hover:bg-accent"
                  >
                    {hit.page != null && (
                      <span className="tabular-nums text-muted-foreground">
                        {t("pageLabel", { page: hit.page })}
                      </span>
                    )}
                    <p className="mt-0.5 line-clamp-3">{hit.snippet}</p>
                  </button>
                ))}
              </>
            )}
          </div>
        </div>
      ) : (
        <div ref={listRef} className="relative min-h-0 flex-1 overflow-y-auto">
          {tab === "thumbnails" ? (
            pdf && pageDims.length > 0 ? (
              <Thumbnails
                pdf={pdf}
                pageDims={pageDims}
                currentPage={currentPage}
                onSelect={go}
                containerRef={listRef}
              />
            ) : (
              <div className="p-3">
                <TableSkeleton rows={4} />
              </div>
            )
          ) : tab === "toc" ? (
            <div className="p-3">
              {outlineLoading ? (
                <TableSkeleton rows={5} />
              ) : outlineError ? (
                <div role="alert">
                  <LibraryError
                    icon={<CloudOff />}
                    title={t("readerTocFailed")}
                    description={errorText(outlineError, t)}
                    detail={errorDetail(outlineError)}
                    action={
                      <button
                        type="button"
                        data-slot="button"
                        onClick={onRetryOutline}
                        className={buttonVariants({ variant: "outline", size: "sm" })}
                      >
                        {t("retry")}
                      </button>
                    }
                  />
                </div>
              ) : !outline || outline.sections.length === 0 ? (
                <LibraryEmpty
                  icon={<ListTree />}
                  title={t("readerTocEmpty")}
                  description={t("readerTocEmptyHint")}
                />
              ) : (
                <nav aria-label={t("readerToc")}>
                  <ul className="space-y-0.5">
                    {outline.sections.map((section, index) => (
                      <li key={`${section.page}-${index}`}>
                        <button
                          type="button"
                          onClick={() => go(section.page)}
                          className={cn(
                            "flex w-full items-baseline gap-2 rounded-lg py-1.5 pr-2 text-left text-xs transition-colors hover:bg-accent",
                            section.page === currentPage && "bg-accent/60 font-medium",
                          )}
                          style={{
                            paddingInlineStart: `${Math.max(0, (section.level ?? 1) - 1) * 0.75 + 0.5}rem`,
                          }}
                        >
                          <span className="min-w-0 flex-1 break-words">{section.title}</span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            {section.page}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </nav>
              )}
            </div>
          ) : (
            <div className="p-3">
              {annotationsLoading ? (
                <TableSkeleton rows={4} />
              ) : annotationsError ? (
                <div role="alert">
                  <LibraryError
                    icon={<CloudOff />}
                    title={t("readerAnnotationsFailed")}
                    description={errorText(annotationsError, t)}
                    detail={errorDetail(annotationsError)}
                  />
                </div>
              ) : annotations.length === 0 ? (
                <LibraryEmpty
                  icon={<MessageSquareText />}
                  title={t("noAnnotations")}
                  description={t("readerAnnotationsHint")}
                />
              ) : (
                <AnnotationGroups
                  annotations={annotations}
                  activeId={activeAnnotationId}
                  onSelect={(annotation) => {
                    onSelectAnnotation(annotation);
                    onNavigate?.();
                  }}
                  pageLabel={(page) => t("pageLabel", { page })}
                />
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** 批注按页分组（页码升序），同页按创建时间——「哪一页说了什么」比时间线好用 */
function AnnotationGroups({
  annotations,
  activeId,
  onSelect,
  pageLabel,
}: {
  annotations: Annotation[];
  activeId: string | null;
  onSelect: (annotation: Annotation) => void;
  pageLabel: (page: number) => string;
}) {
  const grouped = new Map<number, Annotation[]>();
  for (const item of [...annotations].sort(
    (a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt),
  )) {
    const list = grouped.get(item.page);
    if (list) list.push(item);
    else grouped.set(item.page, [item]);
  }
  return (
    <div className="space-y-3">
      {[...grouped.entries()].map(([pageNumber, items]) => (
        <section key={pageNumber}>
          <h4 className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
            <span>{pageLabel(pageNumber)}</span>
            <span className="tabular-nums">{items.length}</span>
          </h4>
          <div className="space-y-1.5">
            {items.map((annotation) => (
              <button
                key={annotation.id}
                type="button"
                onClick={() => onSelect(annotation)}
                className={cn(
                  "w-full rounded-lg border-l-2 px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent/60",
                  annotationBar[annotation.color] ?? annotationBar.yellow,
                  annotation.id === activeId && "bg-accent",
                )}
              >
                <p className="line-clamp-3">“{annotation.quote}”</p>
                {annotation.comment && (
                  <p className="mt-1 text-muted-foreground">{annotation.comment}</p>
                )}
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
