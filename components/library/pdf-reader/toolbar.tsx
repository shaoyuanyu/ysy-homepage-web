"use client";

import { useTranslations } from "next-intl";
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Download,
  ExternalLink,
  Maximize,
  Maximize2,
  MessageSquareText,
  Minimize,
  Moon,
  MoveHorizontal,
  Printer,
  RotateCw,
  Scroll,
  Search,
  Square,
  Sun,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

import { buttonVariants } from "@/components/ui/button";
import { Link } from "@/lib/i18n/navigation";
import { cn } from "@/lib/utils";
import { isImeComposing } from "@/lib/utils/ime";

export type ReaderMode = "paged" | "continuous";
export type FitMode = "page" | "width";

interface ReaderToolbarProps {
  title: string;
  backHref: string;
  page: number;
  totalPages: number;
  pageDraft: string | null;
  onPageDraftChange: (value: string) => void;
  onCommitPageDraft: () => void;
  onCancelPageDraft: () => void;
  onStepPage: (delta: number) => void;
  zoom: number;
  zoomMin: number;
  zoomMax: number;
  onZoom: (delta: number) => void;
  onZoomReset: () => void;
  fit: FitMode;
  onFit: (fit: FitMode) => void;
  mode: ReaderMode;
  onMode: (mode: ReaderMode) => void;
  spread: boolean;
  onSpread: () => void;
  onRotate: () => void;
  inverted: boolean;
  onInvert: () => void;
  onOpenSearch: () => void;
  panelOpen: boolean;
  annotationCount: number;
  onTogglePanel: () => void;
  fullscreen: boolean;
  onFullscreen: () => void;
  onPrint: () => void;
  contentUrl: string;
}

/** 工具栏统一用裸 `buttonVariants()`（原生 button/a/Link + data-slot），整行控件一律 h-8。 */
const iconButton = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "text-muted-foreground hover:text-foreground",
);

export function ReaderToolbar({
  title,
  backHref,
  page,
  totalPages,
  pageDraft,
  onPageDraftChange,
  onCommitPageDraft,
  onCancelPageDraft,
  onStepPage,
  zoom,
  zoomMin,
  zoomMax,
  onZoom,
  onZoomReset,
  fit,
  onFit,
  mode,
  onMode,
  spread,
  onSpread,
  onRotate,
  inverted,
  onInvert,
  onOpenSearch,
  panelOpen,
  annotationCount,
  onTogglePanel,
  fullscreen,
  onFullscreen,
  onPrint,
  contentUrl,
}: ReaderToolbarProps) {
  const t = useTranslations("library");
  const step = mode === "paged" && spread ? 2 : 1;

  return (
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
      <span className="min-w-0 flex-1 basis-32 truncate text-sm font-medium" title={title}>
        {title}
      </span>

      {/* 页码 */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-slot="button"
          onClick={() => onStepPage(-step)}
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
          onChange={(event) => onPageDraftChange(event.target.value.replace(/[^\d]/g, ""))}
          onBlur={onCommitPageDraft}
          onKeyDown={(event) => {
            // 中文输入法组字中按回车是选候选词，不是跳页
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter") {
              onCommitPageDraft();
              event.currentTarget.blur();
            }
            if (event.key === "Escape") {
              onCancelPageDraft();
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
          onClick={() => onStepPage(step)}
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
          onClick={() => onZoom(-1)}
          disabled={zoom <= zoomMin}
          aria-label={t("zoomOut")}
          title={t("zoomOut")}
          className={cn(iconButton, "rounded-r-none")}
        >
          <ZoomOut className="size-4" />
        </button>
        <button
          type="button"
          data-slot="button"
          onClick={onZoomReset}
          aria-label={t("zoomReset")}
          title={t("zoomReset")}
          className={cn(iconButton, "w-12 rounded-none border-x text-xs tabular-nums")}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          data-slot="button"
          onClick={() => onZoom(1)}
          disabled={zoom >= zoomMax}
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
          onClick={() => onFit("width")}
          aria-pressed={fit === "width"}
          aria-label={t("readerFitWidth")}
          title={t("readerFitWidth")}
          className={cn(iconButton, fit === "width" && "bg-muted text-foreground")}
        >
          <MoveHorizontal className="size-4" />
        </button>
        <button
          type="button"
          data-slot="button"
          onClick={() => onFit("page")}
          aria-pressed={fit === "page"}
          aria-label={t("readerFitPage")}
          title={t("readerFitPage")}
          className={cn(iconButton, fit === "page" && "bg-muted text-foreground")}
        >
          <Maximize2 className="size-4" />
        </button>
      </div>

      {/* 翻页 / 连续滚动 · 双页 · 旋转 · 反色 */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-slot="button"
          onClick={() => onMode("paged")}
          aria-pressed={mode === "paged"}
          aria-label={t("readerModePaged")}
          title={t("readerModePaged")}
          className={cn(iconButton, mode === "paged" && "bg-muted text-foreground")}
        >
          <BookOpen className="size-4" />
        </button>
        <button
          type="button"
          data-slot="button"
          onClick={() => onMode("continuous")}
          aria-pressed={mode === "continuous"}
          aria-label={t("readerModeContinuous")}
          title={t("readerModeContinuous")}
          className={cn(iconButton, mode === "continuous" && "bg-muted text-foreground")}
        >
          <Scroll className="size-4" />
        </button>
        {mode === "paged" && (
          <button
            type="button"
            data-slot="button"
            onClick={onSpread}
            aria-pressed={spread}
            aria-label={spread ? t("singlePage") : t("doublePage")}
            title={spread ? t("singlePage") : t("doublePage")}
            className={cn(iconButton, spread && "bg-muted text-foreground")}
          >
            {spread ? <Columns2 className="size-4" /> : <Square className="size-4" />}
          </button>
        )}
        <button
          type="button"
          data-slot="button"
          onClick={onRotate}
          aria-label={t("readerRotate")}
          title={t("readerRotate")}
          className={iconButton}
        >
          <RotateCw className="size-4" />
        </button>
        <button
          type="button"
          data-slot="button"
          onClick={onInvert}
          aria-pressed={inverted}
          aria-label={t("invert")}
          title={t("invert")}
          className={cn(iconButton, inverted && "bg-muted text-foreground")}
        >
          {inverted ? <Moon className="size-4" /> : <Sun className="size-4" />}
        </button>
      </div>

      {/* 搜索 · 侧栏 · 文件兜底 · 全屏 */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-slot="button"
          onClick={onOpenSearch}
          aria-label={t("searchInPdf")}
          title={t("searchInPdf")}
          className={iconButton}
        >
          <Search className="size-4" />
        </button>
        <button
          type="button"
          data-slot="button"
          onClick={onTogglePanel}
          aria-expanded={panelOpen}
          aria-controls="reader-panel"
          aria-label={`${t("readerPanelToggle")} (${annotationCount})`}
          title={t("readerPanelToggle")}
          className={cn(iconButton, panelOpen && "bg-muted text-foreground")}
        >
          <MessageSquareText className="size-4" />
        </button>
        <button
          type="button"
          data-slot="button"
          onClick={onPrint}
          aria-label={t("readerPrint")}
          title={t("readerPrint")}
          className={iconButton}
        >
          <Printer className="size-4" />
        </button>
        <a
          href={contentUrl}
          download
          data-slot="button"
          aria-label={t("readerDownloadPdf")}
          title={t("readerDownloadPdf")}
          className={iconButton}
        >
          <Download className="size-4" />
        </a>
        <a
          href={contentUrl}
          target="_blank"
          rel="noreferrer"
          data-slot="button"
          aria-label={t("readerOpenInNewTab")}
          title={t("readerOpenInNewTab")}
          className={iconButton}
        >
          <ExternalLink className="size-4" />
        </a>
        <button
          type="button"
          data-slot="button"
          onClick={onFullscreen}
          aria-pressed={fullscreen}
          aria-label={fullscreen ? t("readerExitFullscreen") : t("readerFullscreen")}
          title={fullscreen ? t("readerExitFullscreen") : t("readerFullscreen")}
          className={cn(iconButton, fullscreen && "bg-muted text-foreground")}
        >
          {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
        </button>
      </div>
    </div>
  );
}
