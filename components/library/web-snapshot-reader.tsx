"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeft, Clock, Download, ExternalLink, FileWarning, Globe, Loader2 } from "lucide-react";

import { LibraryEmpty, LibraryError } from "@/components/library/primitives";
import { buttonVariants } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi } from "@/lib/library/client";
import { errorDetail, errorText } from "@/lib/library/errors";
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
  backHref,
}: {
  paper: PaperDetail;
  snapshots: WebSnapshot[];
  /** 返回论文的地址（服务端已按 `?from=` 处理好） */
  backHref: string;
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
  const [error, setError] = useState<unknown>(null);
  const [moreError, setMoreError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMoreError(null);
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
        setError(caught);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId, reloadKey]);

  const loadMore = async () => {
    if (nextOffset == null || !activeId) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const result = await libraryApi<WebSnapshotText>(
        `/snapshots/${activeId}/text?offset=${nextOffset}&maxChars=${WINDOW_CHARS}`,
      );
      setText((current) => current + result.text);
      setTotalChars(result.charCount);
      setNextOffset(result.nextOffset);
    } catch (caught) {
      // 续读失败要如实报错：正文已经显示出来的部分不能假装加载完了
      setMoreError(caught);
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

  // 高度与 PdfReader 同一套算法：站点页头 3.5rem + 外壳 pt-4 / pb-6 = 6rem
  return (
    <div className="flex h-[calc(100svh-6rem)] min-h-[26rem] flex-col overflow-hidden rounded-xl border bg-card">
      <div
        role="toolbar"
        aria-label={t("readerToolbar")}
        className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b px-3 py-2"
      >
        <Link
          href={backHref}
          data-slot="button"
          className={cn(
            buttonVariants({ variant: "ghost", size: "default" }),
            "text-muted-foreground",
          )}
        >
          <ArrowLeft data-icon="inline-start" className="size-4" /> {t("backToPaper")}
        </Link>
        <span className="min-w-0 flex-1 basis-32 truncate text-sm font-medium" title={paper.title}>
          {paper.title}
        </span>

        <div className="flex items-center gap-1.5">
          {domain && (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              data-slot="button"
              aria-label={t("readerOpenInNewTab")}
              title={url}
              className={cn(
                buttonVariants({ variant: "ghost", size: "default" }),
                "min-w-0 text-muted-foreground",
              )}
            >
              <span className="truncate">{domain}</span>
              <ExternalLink data-icon="inline-end" className="size-4" />
            </a>
          )}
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
            className={cn(
              buttonVariants({ variant: "ghost", size: "default" }),
              "text-muted-foreground",
            )}
          >
            <Download data-icon="inline-start" className="size-4" /> {t("downloadHtml")}
          </a>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <article className="mx-auto w-full max-w-[72ch] px-5 py-7 sm:px-6">
          <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>{t("webFetchedAt", { date: compactDate(active.fetchedAt ?? active.createdAt) })}</span>
            <span className="tabular-nums">{t("webChars", { count: totalChars || active.charCount })}</span>
            {active.isPrimary && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-foreground">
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
                      : "bg-muted text-muted-foreground",
                )}
              >
                {t.has(`snapshotText_${status}`) ? t(`snapshotText_${status}`) : status}
              </span>
            )}
          </div>

          {loading && (
            <LibraryEmpty
              className="border-0"
              icon={<Loader2 className="animate-spin" />}
              title={t("webTextLoading")}
            />
          )}

          {error != null && (
            <div role="alert">
              <LibraryError
                icon={<FileWarning />}
                title={t("webTextFailed")}
                description={errorText(error, t)}
                detail={errorDetail(error)}
                action={
                  <button
                    type="button"
                    data-slot="button"
                    onClick={() => setReloadKey((key) => key + 1)}
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                  >
                    {t("retry")}
                  </button>
                }
              />
            </div>
          )}

          {pending && (
            <LibraryEmpty
              className="border-0"
              icon={<Clock />}
              title={t("webTextPending")}
            />
          )}

          {failed && (
            <LibraryError
              icon={<FileWarning />}
              title={t("webExtractFailed")}
              description={t("webSaveHint")}
            />
          )}

          {empty && (
            <LibraryEmpty
              icon={<Globe />}
              title={t("webTextEmpty")}
              description={t("webSaveHint")}
              action={
                <Link
                  href={backHref}
                  data-slot="button"
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  {t("backToPaper")}
                </Link>
              }
            />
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

          {moreError != null && (
            <p role="alert" className="mt-6 text-sm text-destructive">
              {errorText(moreError, t)}
            </p>
          )}

          {!loading && error == null && nextOffset != null && (
            <button
              type="button"
              data-slot="button"
              onClick={() => void loadMore()}
              disabled={loadingMore}
              className={cn(
                buttonVariants({ variant: "outline", size: "default" }),
                "mt-6 text-muted-foreground",
              )}
            >
              {loadingMore && <Loader2 data-icon="inline-start" className="size-4 animate-spin" />}
              {loadingMore ? t("webTextLoading") : t("webLoadMore")}
            </button>
          )}
        </article>
      </div>
    </div>
  );
}
