"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeft, Download, ExternalLink, Loader2 } from "lucide-react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { buttonVariants } from "@/components/ui/button";
import { Link } from "@/lib/i18n/navigation";
import { LibraryApiError, libraryApi } from "@/lib/library/client";
import { compactDate, domainOf } from "@/lib/library/format";
import type {
  PaperDetail,
  SnapshotTextStatus,
  WebSnapshot,
  WebSnapshotText,
} from "@/lib/library/types";
import { cn } from "@/lib/utils";

/** 每次取 5 万字符：一份长文通常一次就够，超长文档靠「加载更多」续读，
 *  不会为了一屏正文先把几百 KB 全塞进 React 状态。 */
const WINDOW_CHARS = 50_000;

/** kind=web 的阅读器：`PdfReader` 的网页版——工具栏 + 可滚动正文。
 *  PDF 优先，所以只有「没有 PDF」的网页条目会走到这里。 */
export function WebSnapshotReader({
  paper,
  snapshots,
}: {
  paper: PaperDetail;
  snapshots: WebSnapshot[];
}) {
  const t = useTranslations("library");
  const [activeId, setActiveId] = useState(
    () => snapshots.find((snapshot) => snapshot.isPrimary)?.id ?? snapshots[0]?.id ?? "",
  );
  const active = snapshots.find((snapshot) => snapshot.id === activeId) ?? snapshots[0] ?? null;
  const [text, setText] = useState("");
  const [totalChars, setTotalChars] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [status, setStatus] = useState<SnapshotTextStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setText("");
    setNextOffset(null);
    libraryApi<WebSnapshotText>(`/snapshots/${activeId}/text?offset=0&maxChars=${WINDOW_CHARS}`)
      .then((result) => {
        if (cancelled) return;
        setText(result.text);
        setTotalChars(result.charCount);
        setNextOffset(result.nextOffset);
        setStatus(result.textStatus);
      })
      .catch((caught) => {
        if (cancelled) return;
        setError(caught instanceof LibraryApiError ? caught.message : t("actionFailed"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId, t]);

  const loadMore = async () => {
    if (nextOffset == null || !activeId) return;
    setLoadingMore(true);
    setError(null);
    try {
      const result = await libraryApi<WebSnapshotText>(
        `/snapshots/${activeId}/text?offset=${nextOffset}&maxChars=${WINDOW_CHARS}`,
      );
      setText((current) => current + result.text);
      setTotalChars(result.charCount);
      setNextOffset(result.nextOffset);
    } catch (caught) {
      setError(caught instanceof LibraryApiError ? caught.message : t("actionFailed"));
    } finally {
      setLoadingMore(false);
    }
  };

  // 按空行切段：网页正文的段落边界主要靠空行（抽取器已把块级元素拍平成换行），
  // 段内单换行用 `whitespace-pre-line` 保留（列表项、代码行不能被吞成一行）。
  const paragraphs = useMemo(
    () =>
      text
        // Windows 风格的 \r\n 先归一，否则 \n{2,} 匹配不到段落边界
        .replace(/\r\n?/g, "\n")
        .split(/\n{2,}/)
        .map((paragraph) => paragraph.trim())
        .filter(Boolean),
    [text],
  );

  if (!active) return null;
  const url = active.finalUrl ?? active.url;
  const domain = domainOf(url);
  const versionItems = snapshots.map((snapshot) => ({
    value: snapshot.id,
    label: `${compactDate(snapshot.fetchedAt ?? snapshot.createdAt)} · ${snapshot.charCount}`,
  }));
  // 抽取标成 extracted 但正文为空也按「无正文」处理，否则页面只剩工具栏
  const empty =
    !loading && !error && (status === "empty" || (status === "extracted" && paragraphs.length === 0));
  const pending = !loading && !error && status === "pending";
  const failed = !loading && !error && status === "failed";

  return (
    <div className="flex h-[calc(100svh-11rem)] min-h-[520px] flex-col overflow-hidden rounded-xl border bg-background">
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <Link
          href={`/library/papers/${paper.id}`}
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" /> {t("backToPaper")}
        </Link>
        <span className="mx-1 hidden h-4 w-px bg-border sm:block" />
        <span className="max-w-[38vw] truncate text-xs font-medium">{paper.title}</span>
        {domain && (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            title={url}
          >
            <span className="truncate">{domain}</span>
            <ExternalLink className="size-3 shrink-0" />
          </a>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          {snapshots.length > 1 && (
            <Select
              items={versionItems}
              value={activeId}
              onValueChange={(next) => {
                if (next) setActiveId(next);
              }}
            >
              <SelectTrigger className="h-8 text-xs" aria-label={t("webVersion")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                {versionItems.map((item, index) => (
                  <SelectItem key={item.value} value={item.value} label={item.label}>
                    {item.label}
                    {snapshots[index]?.isPrimary ? ` · ${t("webPrimary")}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <a
            href={`/api/library/snapshots/${active.id}/content`}
            download
            data-slot="button"
            className={buttonVariants({ variant: "outline", size: "xs" })}
          >
            <Download data-icon="inline-start" /> {t("downloadHtml")}
          </a>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <article className="mx-auto w-full max-w-[72ch] px-5 py-7 sm:px-6">
          <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>{t("webFetchedAt", { date: compactDate(active.fetchedAt ?? active.createdAt) })}</span>
            <span className="tabular-nums">{t("webChars", { count: totalChars || active.charCount })}</span>
            {active.isPrimary && (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-primary">
                {t("webPrimary")}
              </span>
            )}
            {status && (
              <span
                className={cn(
                  "rounded px-1.5 py-0.5",
                  status === "extracted"
                    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                    : status === "empty"
                      ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
                      : status === "failed"
                        ? "bg-destructive/10 text-destructive"
                        : "bg-muted text-muted-foreground",
                )}
              >
                {t.has(`snapshotText_${status}`) ? t(`snapshotText_${status}`) : status}
              </span>
            )}
          </div>

          {loading && (
            <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> {t("webTextLoading")}
            </p>
          )}

          {error && (
            <p role="alert" className="py-8 text-sm text-destructive">
              {error}
            </p>
          )}

          {pending && <p className="py-8 text-sm text-muted-foreground">{t("webTextPending")}</p>}

          {failed && (
            <div className="py-8 text-sm">
              <p className="font-medium">{t("webExtractFailed")}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t("webSaveHint")}</p>
            </div>
          )}

          {empty && (
            <div className="py-8 text-sm">
              <p className="font-medium">{t("webTextEmpty")}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t("webSaveHint")}</p>
              <Link
                href={`/library/papers/${paper.id}`}
                className="mt-3 inline-block text-xs underline underline-offset-4"
              >
                {t("backToPaper")}
              </Link>
            </div>
          )}

          {!loading && !error && paragraphs.length > 0 && (
            <div className="space-y-4">
              {paragraphs.map((paragraph, index) => (
                <p
                  key={index}
                  data-longform
                  className="whitespace-pre-line font-serif text-base leading-relaxed text-foreground/90"
                >
                  {paragraph}
                </p>
              ))}
            </div>
          )}

          {!loading && !error && nextOffset != null && (
            <button
              type="button"
              onClick={() => void loadMore()}
              disabled={loadingMore}
              className="mt-6 inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              {loadingMore && <Loader2 className="size-3.5 animate-spin" />}
              {loadingMore ? t("webTextLoading") : t("webLoadMore")}
            </button>
          )}
        </article>
      </div>
    </div>
  );
}
