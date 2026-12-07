"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  CloudOff,
  Columns2,
  Download,
  ExternalLink,
  FileWarning,
  ListTree,
  Loader2,
  Maximize2,
  MessageSquareText,
  Moon,
  MoveHorizontal,
  Search,
  Square,
  Sun,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";

import { LibraryEmpty, LibraryError, TableSkeleton } from "@/components/library/primitives";
import { buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi, patchJson } from "@/lib/library/client";
import { errorDetail, errorText } from "@/lib/library/errors";
import type { Annotation, FulltextSearch, PaperDetail, PdfFile } from "@/lib/library/types";
import { cn } from "@/lib/utils";
import { isImeComposing } from "@/lib/utils/ime";

type Tab = "toc" | "annotations" | "search";
/** `page` = 整页可见（宽高都受限）；`width` = 铺满宽度（纵向滚动） */
type FitMode = "page" | "width";

/** `GET /v1/files/{id}/outline`：PDF 书签。没有书签时 `sections` 为空数组。 */
interface OutlineSection {
  level: number;
  title: string;
  page: number;
}
interface FileOutline {
  fileId: string;
  pageCount: number | null;
  sections: OutlineSection[];
}

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.25;
/** 停留多久才把页码写回阅读进度（翻页过程中不逐页写库） */
const PROGRESS_DWELL_MS = 1200;

/** 批注颜色 → 左边框 + 淡底色。颜色名本身不展示：`yellow/green` 是数据枚举，不是文案。 */
const annotationTone: Record<string, string> = {
  yellow: "border-l-amber-400 bg-amber-50/70 dark:bg-amber-950/25",
  green: "border-l-emerald-400 bg-emerald-50/70 dark:bg-emerald-950/25",
  blue: "border-l-sky-400 bg-sky-50/70 dark:bg-sky-950/25",
  pink: "border-l-pink-400 bg-pink-50/70 dark:bg-pink-950/25",
  purple: "border-l-violet-400 bg-violet-50/70 dark:bg-violet-950/25",
};

/** 页面上的高亮叠层：半透明**填充**（不是 2px 描边——描边会盖住字形）。 */
const highlightFill: Record<string, string> = {
  yellow: "bg-amber-400/35",
  green: "bg-emerald-400/30",
  blue: "bg-sky-400/30",
  pink: "bg-pink-400/30",
  purple: "bg-violet-400/30",
};

/** 工具栏统一用裸 `buttonVariants()`（原生 button/a/Link + data-slot），
 *  整行控件高度一律 h-8（`size="icon"` = size-8，`size="default"` = h-8）。 */
const iconButton = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "text-muted-foreground hover:text-foreground",
);

export function PdfReader({
  paper,
  file,
  backHref,
}: {
  paper: PaperDetail;
  file: PdfFile;
  /** 返回论文的地址（服务端已按 `?from=` 处理好） */
  backHref: string;
}) {
  const t = useTranslations("library");
  const containerRef = useRef<HTMLDivElement>(null);
  const leftRef = useRef<HTMLCanvasElement>(null);
  const rightRef = useRef<HTMLCanvasElement>(null);
  const renderSeq = useRef(0);
  const renderTask = useRef<{ cancel: () => void } | null>(null);
  /** 目录已经为哪个 file 请求过（换文件 / 手动重试时重置） */
  const outlineFor = useRef<string | null>(null);

  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  // 从上次读到的页继续（progress_page 由 state API 持久化）
  const [page, setPage] = useState(() => {
    const saved = paper.state.progressPage;
    return saved && saved > 0 ? saved : 1;
  });
  /** 页码输入框的草稿：null = 显示真实页码 */
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const lastSavedPage = useRef<number | null>(paper.state.progressPage ?? null);
  /** 状态在阅读器里会被自动改写（未读/待读 → 在读、末页点「标记已读」），用 ref 跟住最新值 */
  const statusRef = useRef(paper.state.status);
  /** 已经为哪一页的「读到末页」提示过：同一篇只提示一次 */
  const promptedFor = useRef<number | null>(null);
  // 默认单页 + 整页可见：阅读区宽度（含右侧栏）只有 ~540px，双页会缩到 240px/页；
  // 深色主题自动切反色（白色 PDF 在夜里刺眼），浅色保持原样。
  const [spread, setSpread] = useState(false);
  const [inverted, setInverted] = useState(false);
  const [fitMode, setFitMode] = useState<FitMode>("page");
  const [zoom, setZoom] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [renderError, setRenderError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [resizeTick, setResizeTick] = useState(0);

  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [annotationsLoading, setAnnotationsLoading] = useState(true);
  const [annotationsError, setAnnotationsError] = useState<unknown>(null);

  const [outline, setOutline] = useState<FileOutline | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<unknown>(null);
  const [outlineReload, setOutlineReload] = useState(0);

  const [tab, setTab] = useState<Tab>("annotations");
  /** 桌面右栏（md+）与窄屏抽屉（<md）各有一个开关，Esc 关掉当前打开的那个 */
  const [panelOpen, setPanelOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<FulltextSearch["hits"]>([]);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<unknown>(null);

  useEffect(() => {
    // 首次进入按当前主题决定是否反色（PDF 加载是异步的，不会有可感知的闪烁）
    setInverted(window.document.documentElement.classList.contains("dark"));
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 768px)");
    const sync = () => setNarrow(!media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let task: { destroy: () => Promise<void> } | null = null;
    setLoading(true);
    setLoadError(null);
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        const loadingTask = pdfjs.getDocument({
          url: `/api/library/files/${file.id}/content`,
          withCredentials: true,
        });
        task = loadingTask;
        const loaded = await loadingTask.promise;
        if (!cancelled) {
          setDocument(loaded);
          setLoading(false);
          // progress_page 可能来自删过页的旧文件：夹到有效页码
          setPage((current) => Math.min(current, loaded.numPages));
        }
      } catch (caught) {
        if (!cancelled) {
          setLoading(false);
          setLoadError(caught);
        }
      }
    })();
    return () => {
      cancelled = true;
      void task?.destroy();
    };
  }, [file.id, reloadKey, t]);

  useEffect(() => {
    let cancelled = false;
    setAnnotationsLoading(true);
    setAnnotationsError(null);
    libraryApi<Annotation[]>(`/papers/${paper.id}/annotations`)
      .then((items) => {
        if (!cancelled) setAnnotations(items.filter((item) => item.pdfFileId === file.id));
      })
      .catch((caught) => {
        if (!cancelled) setAnnotationsError(caught);
      })
      .finally(() => {
        if (!cancelled) setAnnotationsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [paper.id, file.id]);

  // 目录：只有切到「目录」页签才请求（书签可能很长，首页不该为它多跑一次）。
  // 「已请求过」记在 ref 里而不是 state / cleanup：请求期间若因 state 变化重跑 effect，
  // cleanup 会把在途请求标记为取消，目录就永远停在 loading。
  useEffect(() => {
    setOutline(null);
    setOutlineError(null);
  }, [file.id]);

  useEffect(() => {
    if (tab !== "toc" || outlineFor.current === file.id) return;
    outlineFor.current = file.id;
    setOutlineLoading(true);
    libraryApi<FileOutline>(`/files/${file.id}/outline`)
      .then((result) => {
        setOutline({
          fileId: result?.fileId ?? file.id,
          pageCount: result?.pageCount ?? null,
          // 后端字段可能随版本变化：只保留页码可用的条目，避免跳到 NaN 页
          sections: Array.isArray(result?.sections)
            ? result.sections
                .filter((section) => section && Number.isFinite(section.page))
                .map((section) => ({
                  level: Number.isFinite(section.level) ? section.level : 1,
                  title: section.title ?? "",
                  page: section.page,
                }))
            : [],
        });
      })
      .catch((caught) => setOutlineError(caught))
      .finally(() => setOutlineLoading(false));
  }, [tab, file.id, outlineReload]);

  // 侧栏开合 / 窗口变化会改阅读区尺寸：重新按当前 fit 模式渲染，否则画布停在旧宽度
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => setResizeTick((tick) => tick + 1));
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const renderPages = useCallback(async (trigger: number) => {
    // `trigger`（= reloadKey + resizeTick）本身不参与计算：它只是「侧栏开合 / 窗口尺寸
    // 变化 / 手动重试」之后让本函数重跑一次的信号。
    void trigger;
    const container = containerRef.current;
    if (!document || !container) return;
    const pages = spread ? [page, page + 1].filter((value) => value <= document.numPages) : [page];
    const runId = renderSeq.current + 1;
    renderSeq.current = runId;
    renderTask.current?.cancel();
    try {
      const pdfPages = await Promise.all(pages.map((value) => document.getPage(value)));
      if (renderSeq.current !== runId) return;
      const base = pdfPages[0].getViewport({ scale: 1 });
      const availableWidth = Math.max(container.clientWidth - 48, 320);
      const availableHeight = Math.max(container.clientHeight - 48, 320);
      const widthFit = availableWidth / (base.width * pages.length + 24);
      // 「适合页面」同时受宽、高约束：只按宽度铺满时，A4 竖版页面会比阅读区高 40~60px，
      // 页码与页脚落在初始视口外（实测 1440 下页面高 696 / 区域高 652）。
      const fit = fitMode === "width" ? widthFit : Math.min(widthFit, availableHeight / base.height);
      // zoom=1 时按 fit 铺满；放大后容器可滚动（手机上字太小只能靠它）
      const scale = Math.min(3, Math.max(0.35, fit * zoom));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const canvases = [leftRef.current, rightRef.current];
      for (let index = 0; index < pdfPages.length; index += 1) {
        if (renderSeq.current !== runId) return;
        const canvas = canvases[index];
        if (!canvas) continue;
        const viewport = pdfPages[index].getViewport({ scale });
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const context = canvas.getContext("2d");
        if (!context) continue;
        const task = pdfPages[index].render({
          canvas,
          canvasContext: context,
          viewport,
          transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
        });
        renderTask.current = task;
        await task.promise;
      }
      if (renderSeq.current === runId) setRenderError(null);
    } catch (caught) {
      if (renderSeq.current !== runId) return;
      // 翻页/缩放打断上一次渲染是正常路径，不是错误
      if ((caught as { name?: string } | null)?.name === "RenderingCancelledException") return;
      setRenderError(caught);
    }
  }, [document, page, spread, zoom, fitMode]);

  useEffect(() => {
    void renderPages(reloadKey + resizeTick);
    return () => {
      renderSeq.current += 1;
      renderTask.current?.cancel();
    };
  }, [renderPages, reloadKey, resizeTick]);

  // 停留 1.2s 后把页码写回进度（翻页过程中不逐页写库）；失败要告诉用户，不能静默吞掉。
  //
  // 顺带把状态和进度联动起来（2026-12-07 用户选「自动转在读 + 末页提示」）：
  // - 真的翻过第 1 页（page ≥ 2）后，未读 / 待读自动改成在读 —— 只打开第一页看一眼
  //   不算「在读」，所以不夹带状态；
  // - 读到最后一页且还不是已读 / 已略读时，提示一次「标记为已读？」（不自动改）。
  useEffect(() => {
    if (!document || lastSavedPage.current === page) return;
    const timer = window.setTimeout(() => {
      lastSavedPage.current = page;
      const patch: Record<string, unknown> = { progress_page: page };
      const current = statusRef.current;
      const autoReading = page >= 2 && (current === "unread" || current === "queued");
      if (autoReading) patch.status = "reading";
      patchJson(`/papers/${paper.id}/state`, patch)
        .then(() => {
          if (autoReading) statusRef.current = "reading";
          const last = document.numPages;
          if (
            page >= last &&
            statusRef.current !== "read" &&
            statusRef.current !== "skimmed" &&
            promptedFor.current !== last
          ) {
            promptedFor.current = last;
            toast.add({
              title: t("markReadPrompt"),
              type: "info",
              actionProps: {
                children: t("markRead"),
                onClick: () => {
                  statusRef.current = "read";
                  patchJson(`/papers/${paper.id}/state`, { status: "read" }).catch((caught) => {
                    statusRef.current = current;
                    toast.add({ title: errorText(caught, t), type: "error" });
                  });
                },
              },
            });
          }
        })
        .catch((caught) => {
          // 允许下次翻页时重试
          lastSavedPage.current = null;
          toast.add({ title: errorText(caught, t), type: "error" });
        });
    }, PROGRESS_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [page, document, paper.id, t]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement)
      ) {
        return;
      }
      const total = document?.numPages ?? 1;
      const step = spread ? 2 : 1;
      switch (event.key) {
        case "ArrowLeft":
          setPage((value) => Math.max(1, value - step));
          break;
        case "ArrowRight":
          setPage((value) => Math.min(total, value + step));
          break;
        case "+":
        case "=":
          setZoom((value) => Math.min(ZOOM_MAX, Number((value + ZOOM_STEP).toFixed(2))));
          break;
        case "-":
        case "_":
          setZoom((value) => Math.max(ZOOM_MIN, Number((value - ZOOM_STEP).toFixed(2))));
          break;
        case "0":
          setZoom(1);
          break;
        case "f":
          setFitMode("width");
          break;
        case "d":
          setSpread((value) => !value);
          break;
        case "i":
          setInverted((value) => !value);
          break;
        case "Escape":
          // 没有可关的抽屉/侧栏时不拦 Esc（留给浏览器与其它弹层）
          if (drawerOpen) setDrawerOpen(false);
          else if (panelOpen) setPanelOpen(false);
          else return;
          break;
        default:
          return;
      }
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [document?.numPages, spread, drawerOpen, panelOpen]);

  const totalPages = document?.numPages ?? 1;
  const goToPage = (next: number) => {
    if (!Number.isFinite(next)) return;
    setPage(Math.max(1, Math.min(totalPages, Math.trunc(next))));
  };

  const commitPageDraft = () => {
    if (pageDraft === null) return;
    const value = Number(pageDraft);
    setPageDraft(null);
    if (pageDraft.trim() !== "" && Number.isFinite(value) && value >= 1) goToPage(value);
  };

  const retry = () => {
    setDocument(null);
    setLoadError(null);
    setRenderError(null);
    setLoading(true);
    setReloadKey((key) => key + 1);
  };

  const retryOutline = () => {
    outlineFor.current = null;
    setOutlineError(null);
    setOutlineReload((count) => count + 1);
  };

  const runSearch = async () => {
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearching(true);
    setSearchError(null);
    setTab("search");
    try {
      const result = await libraryApi<FulltextSearch>(
        `/files/${file.id}/search?q=${encodeURIComponent(trimmed)}&limit=30`,
      );
      setHits(result.hits ?? []);
    } catch (caught) {
      setHits([]);
      setSearchError(caught);
    } finally {
      setSearched(true);
      setSearching(false);
    }
  };

  const openPanel = (next: Tab) => {
    setTab(next);
    setPanelOpen(true);
    setDrawerOpen(true);
  };

  const togglePanel = () => {
    if (narrow) setDrawerOpen((value) => !value);
    else setPanelOpen((value) => !value);
  };

  const visibleAnnotations = annotations.filter((item) => {
    if (spread) return item.page === page || item.page === page + 1;
    return item.page === page;
  });
  const spreadPages = spread
    ? [page, ...(document && page + 1 <= document.numPages ? [page + 1] : [])]
    : [page];

  /** 批注按页分组（页码升序），同页按创建时间——侧栏里「哪一页说了什么」比时间线更好用。 */
  const annotationGroups = useMemo(() => {
    const grouped = new Map<number, Annotation[]>();
    for (const item of [...annotations].sort(
      (a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt),
    )) {
      const list = grouped.get(item.page);
      if (list) list.push(item);
      else grouped.set(item.page, [item]);
    }
    return [...grouped.entries()];
  }, [annotations]);

  // 高度按 -6rem 算：站点页头 h-14（3.5rem + 1px 边框）+ 阅读器外壳的 pt-4（1rem）
  // + pb-6（1.5rem）= 6rem。旧版的 -11rem 是按「页头 + 概览条 + 侧栏」的旧外壳调的，
  // 现在那些都不渲染了；-6rem 让阅读器正好落在首屏内，页面不需要滚动第二遍。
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

        {/* 页码 */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-slot="button"
            onClick={() => setPage((value) => Math.max(1, value - (spread ? 2 : 1)))}
            disabled={page <= 1}
            aria-label={t("previousPage")}
            title={t("previousPage")}
            className={iconButton}
          >
            <ChevronLeft className="size-4" />
          </button>
          <input
            value={pageDraft ?? String(page)}
            inputMode="numeric"
            onChange={(event) => setPageDraft(event.target.value.replace(/[^\d]/g, ""))}
            onBlur={commitPageDraft}
            onKeyDown={(event) => {
              // 中文输入法组字中按回车是选候选词，不是跳页
              if (isImeComposing(event.nativeEvent)) return;
              if (event.key === "Enter") {
                commitPageDraft();
                event.currentTarget.blur();
              }
              if (event.key === "Escape") {
                setPageDraft(null);
                event.currentTarget.blur();
              }
            }}
            aria-label={t("pageNumber")}
            className="h-8 w-14 rounded-lg border-2 border-input bg-transparent px-1 text-center text-sm tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40"
          />
          <span className="text-xs tabular-nums text-muted-foreground">/ {totalPages}</span>
          <button
            type="button"
            data-slot="button"
            onClick={() => setPage((value) => Math.min(totalPages, value + (spread ? 2 : 1)))}
            disabled={page >= totalPages}
            aria-label={t("nextPage")}
            title={t("nextPage")}
            className={iconButton}
          >
            <ChevronRight className="size-4" />
          </button>
        </div>

        {/* 缩放 */}
        <div className="flex items-center rounded-lg border">
          <button
            type="button"
            data-slot="button"
            onClick={() =>
              setZoom((value) => Math.max(ZOOM_MIN, Number((value - ZOOM_STEP).toFixed(2))))
            }
            disabled={zoom <= ZOOM_MIN}
            aria-label={t("zoomOut")}
            title={t("zoomOut")}
            className={cn(iconButton, "rounded-r-none")}
          >
            <ZoomOut className="size-4" />
          </button>
          <button
            type="button"
            data-slot="button"
            onClick={() => setZoom(1)}
            aria-label={t("zoomReset")}
            title={t("zoomReset")}
            className={cn(
              iconButton,
              "w-12 rounded-none border-x text-xs tabular-nums",
            )}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            data-slot="button"
            onClick={() =>
              setZoom((value) => Math.min(ZOOM_MAX, Number((value + ZOOM_STEP).toFixed(2))))
            }
            disabled={zoom >= ZOOM_MAX}
            aria-label={t("zoomIn")}
            title={t("zoomIn")}
            className={cn(iconButton, "rounded-l-none")}
          >
            <ZoomIn className="size-4" />
          </button>
        </div>

        {/* 适合宽度 / 适合页面 */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-slot="button"
            onClick={() => setFitMode("width")}
            aria-pressed={fitMode === "width"}
            aria-label={t("readerFitWidth")}
            title={t("readerFitWidth")}
            className={cn(iconButton, fitMode === "width" && "bg-muted text-foreground")}
          >
            <MoveHorizontal className="size-4" />
          </button>
          <button
            type="button"
            data-slot="button"
            onClick={() => setFitMode("page")}
            aria-pressed={fitMode === "page"}
            aria-label={t("readerFitPage")}
            title={t("readerFitPage")}
            className={cn(iconButton, fitMode === "page" && "bg-muted text-foreground")}
          >
            <Maximize2 className="size-4" />
          </button>
        </div>

        {/* 单页 / 双页 · 反色 */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-slot="button"
            onClick={() => setSpread((value) => !value)}
            aria-pressed={spread}
            aria-label={spread ? t("singlePage") : t("doublePage")}
            title={spread ? t("singlePage") : t("doublePage")}
            className={cn(iconButton, spread && "bg-muted text-foreground")}
          >
            {spread ? <Columns2 className="size-4" /> : <Square className="size-4" />}
          </button>
          <button
            type="button"
            data-slot="button"
            onClick={() => setInverted((value) => !value)}
            aria-pressed={inverted}
            aria-label={t("invert")}
            title={t("invert")}
            className={cn(iconButton, inverted && "bg-muted text-foreground")}
          >
            {inverted ? <Moon className="size-4" /> : <Sun className="size-4" />}
          </button>
        </div>

        {/* 搜索 · 侧栏 · 文件兜底 */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-slot="button"
            onClick={() => openPanel("search")}
            aria-label={t("searchInPdf")}
            title={t("searchInPdf")}
            className={iconButton}
          >
            <Search className="size-4" />
          </button>
          <button
            type="button"
            data-slot="button"
            onClick={togglePanel}
            aria-expanded={narrow ? drawerOpen : panelOpen}
            aria-controls="reader-panel"
            aria-label={`${t("readerPanelToggle")} (${annotations.length})`}
            title={t("readerPanelToggle")}
            className={cn(iconButton, (narrow ? drawerOpen : panelOpen) && "bg-muted text-foreground")}
          >
            <MessageSquareText className="size-4" />
          </button>
          <a
            href={`/api/library/files/${file.id}/content`}
            download
            data-slot="button"
            aria-label={t("readerDownloadPdf")}
            title={t("readerDownloadPdf")}
            className={iconButton}
          >
            <Download className="size-4" />
          </a>
          <a
            href={`/api/library/files/${file.id}/content`}
            target="_blank"
            rel="noreferrer"
            data-slot="button"
            aria-label={t("readerOpenInNewTab")}
            title={t("readerOpenInNewTab")}
            className={iconButton}
          >
            <ExternalLink className="size-4" />
          </a>
        </div>
      </div>

      {/* 阅读进度：比页码更直观地知道「读到哪里」 */}
      <div
        className="h-0.5 shrink-0 bg-muted/60"
        role="progressbar"
        aria-label={t("readingProgress")}
        aria-valuemin={1}
        aria-valuemax={totalPages}
        aria-valuenow={page}
      >
        <div
          className="h-full rounded-r-full bg-foreground/40 transition-[width] duration-300 dark:bg-foreground/55"
          style={{ width: `${document ? (page / totalPages) * 100 : 0}%` }}
        />
      </div>

      <div className="relative flex min-h-0 flex-1">
        <div
          ref={containerRef}
          className="relative flex min-w-0 flex-1 items-start justify-center overflow-auto bg-muted/30 p-4"
        >
          {loading ? (
            <div className="my-auto w-full max-w-md">
              <LibraryEmpty
                className="border-0"
                icon={<Loader2 className="animate-spin" />}
                title={t("readerLoading")}
              />
            </div>
          ) : loadError ? (
            <div className="my-auto w-full max-w-md">
              <LibraryError
                className="border-0"
                icon={<FileWarning />}
                title={t("readerLoadFailed")}
                description={errorText(loadError, t)}
                detail={errorDetail(loadError)}
                action={
                  <button
                    type="button"
                    data-slot="button"
                    onClick={retry}
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                  >
                    {t("retry")}
                  </button>
                }
              />
            </div>
          ) : renderError ? (
            <div className="my-auto w-full max-w-md">
              <LibraryError
                className="border-0"
                icon={<FileWarning />}
                title={t("readerLoadFailed")}
                description={errorText(renderError, t)}
                detail={errorDetail(renderError)}
                action={
                  <button
                    type="button"
                    data-slot="button"
                    onClick={retry}
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                  >
                    {t("retry")}
                  </button>
                }
              />
            </div>
          ) : (
            /* my-auto：内容小于容器时垂直居中，放大超出时自动归零，顶部仍可滚到
               （flex 的 items-center + overflow 会把超出部分的上缘裁掉） */
            <div className="my-auto flex items-start gap-3">
              {spreadPages.map((pageNumber, index) => (
                <div key={pageNumber} className="relative shadow-lg">
                  {/* 反色同时作用于画布与高亮叠层：两者必须一起变，否则反色后
                      黄高亮会变成与白底同色的「看不见」或与黑字糊在一起。 */}
                  <div className={cn(inverted && "brightness-[.92] invert hue-rotate-180")}>
                    <canvas
                      ref={index === 0 ? leftRef : rightRef}
                      className="block max-w-full bg-white"
                    />
                    <div className="pointer-events-none absolute inset-0">
                      {visibleAnnotations
                        .filter((item) => item.page === pageNumber)
                        .map((item) => (
                          <div key={item.id}>
                            {item.rects.map((rect, rectIndex) => (
                              <div
                                key={rectIndex}
                                className={cn(
                                  "absolute",
                                  highlightFill[item.color] ?? highlightFill.yellow,
                                )}
                                style={{
                                  left: `${rect.x * 100}%`,
                                  top: `${rect.y * 100}%`,
                                  width: `${rect.w * 100}%`,
                                  height: `${rect.h * 100}%`,
                                }}
                              />
                            ))}
                          </div>
                        ))}
                    </div>
                  </div>
                  <span className="absolute right-2 bottom-2 rounded bg-black/55 px-1.5 py-0.5 text-xs tabular-nums text-white">
                    {pageNumber}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <aside
          id="reader-panel"
          aria-label={t("readerPanelToggle")}
          className={cn(
            "z-20 flex-col bg-card",
            // <md：覆盖在阅读区上的抽屉；md+：常驻 320px 右栏（可由工具栏开关）
            drawerOpen ? "absolute inset-0 flex" : "hidden",
            panelOpen
              ? "md:static md:z-auto md:flex md:w-80 md:shrink-0 md:border-l"
              : "md:hidden",
          )}
        >
          <div className="flex items-stretch border-b text-xs" role="tablist">
            {(
              [
                { id: "toc", label: t("readerToc") },
                { id: "annotations", label: t("annotations"), count: annotations.length },
                { id: "search", label: t("search") },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={cn(
                  "-mb-px flex-1 border-b-2 px-2 py-2.5 transition-colors",
                  tab === item.id
                    ? "border-foreground font-medium text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {item.label}
                {"count" in item && (
                  <span className="ml-1 tabular-nums text-muted-foreground">{item.count}</span>
                )}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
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
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    // 中文检索词很常见：组字中按 Enter 是选候选词，不是发起搜索
                    if (isImeComposing(event.nativeEvent)) return;
                    if (event.key === "Enter") void runSearch();
                  }}
                  placeholder={t("searchInPdf")}
                  aria-label={t("searchInPdf")}
                  className="h-8 text-sm"
                />
                <button
                  type="button"
                  data-slot="button"
                  onClick={() => void runSearch()}
                  disabled={searching}
                  aria-label={t("search")}
                  title={t("search")}
                  className={iconButton}
                >
                  {searching ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Search className="size-4" />
                  )}
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {searching ? (
                  <TableSkeleton rows={3} />
                ) : searchError ? (
                  <div role="alert">
                    <LibraryError
                      icon={<CloudOff />}
                      title={t("readerSearchFailed")}
                      description={errorText(searchError, t)}
                      detail={errorDetail(searchError)}
                    />
                  </div>
                ) : !searched ? (
                  <p className="p-1 text-xs text-muted-foreground">{t("readerSearchHint")}</p>
                ) : hits.length === 0 ? (
                  <p className="p-1 text-xs text-muted-foreground">{t("noSearchResults")}</p>
                ) : (
                  <>
                    <p className="px-2 py-1 text-xs tabular-nums text-muted-foreground">
                      {t("readerSearchHits", { count: hits.length })}
                    </p>
                    {hits.map((hit, index) => (
                      <button
                        key={`${hit.page}-${index}`}
                        type="button"
                        onClick={() => {
                          // /files/{id}/search 的命中都带页码；类型上 page 可为 null
                          // （全文检索的网页命中没有页码），这里防御一下即可
                          if (hit.page != null) goToPage(hit.page);
                          setDrawerOpen(false);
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
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {tab === "toc" ? (
                outlineLoading ? (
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
                          onClick={retryOutline}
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
                            onClick={() => {
                              goToPage(section.page);
                              setDrawerOpen(false);
                            }}
                            className={cn(
                              "flex w-full items-baseline gap-2 rounded-lg py-1.5 pr-2 text-left text-xs transition-colors hover:bg-accent",
                              section.page === page && "bg-accent/60 font-medium",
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
                )
              ) : annotationsLoading ? (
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
                <div className="space-y-3">
                  {annotationGroups.map(([pageNumber, items]) => (
                    <section key={pageNumber}>
                      <h4 className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                        <span>{t("pageLabel", { page: pageNumber })}</span>
                        <span className="tabular-nums">{items.length}</span>
                      </h4>
                      <div className="space-y-1.5">
                        {items.map((annotation) => (
                          <button
                            key={annotation.id}
                            type="button"
                            onClick={() => {
                              goToPage(annotation.page);
                              setDrawerOpen(false);
                            }}
                            className={cn(
                              "w-full rounded-lg border-l-2 px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent/60",
                              annotationTone[annotation.color] ?? annotationTone.yellow,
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
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
