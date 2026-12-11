"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CloudOff, FileWarning, Loader2 } from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";

import { LibraryEmpty, LibraryError } from "@/components/library/primitives";
import { buttonVariants } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { deleteJson, libraryApi, patchJson, postJson } from "@/lib/library/client";
import { errorDetail, errorText } from "@/lib/library/errors";
import type { Annotation, FulltextSearch, PaperDetail, PdfFile } from "@/lib/library/types";
import { PREFERENCE_KEYS } from "@/lib/preferences/registry";
import { useOwnerPreferences } from "@/lib/preferences/use-owner-preferences";
import { cn } from "@/lib/utils";

import { AnnotationEditor, SelectionBar } from "./annotation-ui";
import type { AnnotationColor } from "./annotation-colors";
import { ReaderPanel, type FileOutline, type PanelTab } from "./panel";
import { PageView, type PageSelection } from "./page-view";
import {
  findDocumentMatches,
  loadPageDims,
  loadPdfjs,
  type PageDims,
  type TextMatch,
} from "./pdfjs";
import { ReaderToolbar, type FitMode, type ReaderMode } from "./toolbar";

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.25;
/** 停留多久才把页码写回阅读进度（翻页过程中不逐页写库） */
const PROGRESS_DWELL_MS = 1200;
const PAGE_GAP = 16;

const PANEL_TABS: PanelTab[] = ["thumbnails", "toc", "annotations", "search"];

/** 跨会话记住的视图偏好（存站主偏好 `library:reader`，sanitize 在 preferences/registry） */
interface ReaderPrefs {
  mode: ReaderMode;
  fit: FitMode;
  zoom: number;
  spread: boolean;
  /** null = 跟随站点主题（深色自动反色） */
  invert: boolean | null;
  panel: boolean;
  tab: PanelTab;
}

const DEFAULT_PREFS: ReaderPrefs = {
  mode: "paged",
  fit: "page",
  zoom: 1,
  spread: false,
  invert: null,
  panel: true,
  tab: "annotations",
};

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
  const { ready: prefsReady, prefs, setPref } = useOwnerPreferences();
  const contentUrl = `/api/library/files/${file.id}/content`;

  const rootRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  /** 连续滚动时用来算「当前页」的页面元素表 */
  const pageEls = useRef(new Map<number, HTMLDivElement>());

  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [pageDims, setPageDims] = useState<PageDims[]>([]);
  /** 阅读区滚动容器（既是 ref 也是 state：尺寸 / 子组件的 root 都要它） */
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);

  // 从上次读到的页继续（progress_page 由 state API 持久化）
  const [page, setPage] = useState(() => {
    const saved = paper.state.progressPage;
    return saved && saved > 0 ? saved : 1;
  });
  const pageRef = useRef(page);
  pageRef.current = page;
  /** 页码输入框的草稿：null = 显示真实页码 */
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const lastSavedPage = useRef<number | null>(paper.state.progressPage ?? null);
  /** 状态在阅读器里会被自动改写（未读/待读 → 在读、末页点「标记已读」），用 ref 跟住最新值 */
  const statusRef = useRef(paper.state.status);
  /** 已经为哪一页的「读到末页」提示过：同一篇只提示一次 */
  const promptedFor = useRef<number | null>(null);
  /** 翻页 / 跳页后要把滚动条带到目标页（滚动自己触发的页码变化不能反向再滚） */
  const pendingScroll = useRef(false);

  // 默认单页 + 整页可见：阅读区宽度（含右侧栏）只有 ~540px，双页会缩到 240px/页；
  // 深色主题自动切反色（白色 PDF 在夜里刺眼），浅色保持原样。
  const [mode, setMode] = useState<ReaderMode>(DEFAULT_PREFS.mode);
  const [spread, setSpread] = useState(DEFAULT_PREFS.spread);
  const [fitMode, setFitMode] = useState<FitMode>(DEFAULT_PREFS.fit);
  const [zoom, setZoom] = useState(DEFAULT_PREFS.zoom);
  const [rotation, setRotation] = useState(0);
  const [inverted, setInverted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [renderError, setRenderError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [resizeTick, setResizeTick] = useState(0);

  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [annotationsLoading, setAnnotationsLoading] = useState(true);
  const [annotationsError, setAnnotationsError] = useState<unknown>(null);
  const [annotationBusy, setAnnotationBusy] = useState(false);
  /** 选区工具条（待创建的高亮） */
  const [selection, setSelection] = useState<PageSelection | null>(null);
  /** 批注编辑条（点已有高亮） */
  const [editing, setEditing] = useState<{
    annotation: Annotation;
    point: { x: number; y: number };
  } | null>(null);

  const [outline, setOutline] = useState<FileOutline | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<unknown>(null);
  const [outlineReload, setOutlineReload] = useState(0);
  /** 目录已经为哪个 file 请求过（换文件 / 手动重试时重置） */
  const outlineFor = useRef<string | null>(null);

  const [tab, setTab] = useState<PanelTab>(DEFAULT_PREFS.tab);
  /** 桌面右栏（md+）与窄屏抽屉（<md）各有一个开关，Esc 关掉当前打开的那个 */
  const [panelOpen, setPanelOpen] = useState(DEFAULT_PREFS.panel);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);

  const [query, setQuery] = useState("");
  /** 已提交并正在高亮的搜索词 */
  const [submitted, setSubmitted] = useState("");
  const [matches, setMatches] = useState<TextMatch[]>([]);
  const [activeMatch, setActiveMatch] = useState(-1);
  const [hits, setHits] = useState<FulltextSearch["hits"]>([]);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<unknown>(null);

  /* ----------------------------- 偏好 ----------------------------- */

  const prefsRef = useRef<ReaderPrefs>(DEFAULT_PREFS);
  const appliedPrefs = useRef(false);
  useEffect(() => {
    if (!prefsReady || appliedPrefs.current) return;
    appliedPrefs.current = true;
    const stored = prefs[PREFERENCE_KEYS.LIBRARY_READER];
    if (!stored || typeof stored !== "object") return;
    const value = stored as Partial<ReaderPrefs>;
    const next: ReaderPrefs = { ...DEFAULT_PREFS, ...value };
    if (!PANEL_TABS.includes(next.tab)) next.tab = DEFAULT_PREFS.tab;
    prefsRef.current = next;
    setMode(next.mode);
    setFitMode(next.fit);
    setZoom(next.zoom);
    setSpread(next.spread);
    if (typeof next.invert === "boolean") setInverted(next.invert);
    setPanelOpen(next.panel);
    setTab(next.tab);
  }, [prefsReady, prefs]);

  /** 改视图偏好：立即生效 + 写回站主偏好（跨设备同步） */
  const updatePrefs = useCallback(
    (patch: Partial<ReaderPrefs>) => {
      const next = { ...prefsRef.current, ...patch };
      prefsRef.current = next;
      setPref(PREFERENCE_KEYS.LIBRARY_READER, next);
    },
    [setPref],
  );

  /* ----------------------------- 加载 ----------------------------- */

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
    setPdf(null);
    setPageDims([]);
    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        const loadingTask = pdfjs.getDocument({ url: contentUrl, withCredentials: true });
        task = loadingTask;
        const loaded = await loadingTask.promise;
        if (cancelled) return;
        const dims = await loadPageDims(loaded);
        if (cancelled) return;
        setPdf(loaded);
        setPageDims(dims);
        setLoading(false);
        // progress_page 可能来自删过页的旧文件：夹到有效页码
        setPage((current) => Math.min(current, loaded.numPages));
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
  }, [contentUrl, reloadKey]);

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

  // 侧栏开合 / 窗口变化会改阅读区尺寸：重新按当前 fit 模式算缩放
  useEffect(() => {
    if (!scrollEl) return;
    const observer = new ResizeObserver(() => setResizeTick((tick) => tick + 1));
    observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [scrollEl]);

  useEffect(() => {
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  /* ----------------------------- 几何 ----------------------------- */

  const totalPages = pdf?.numPages ?? 1;

  /**
   * 缩放：zoom=1 时按 fit 铺满；放大后容器可滚动（手机上字太小只能靠它）。
   * 用「全篇最宽 / 最高的那页」当基准，连续滚动时各页共用一个比例，翻页不会跳变。
   */
  const scale = useMemo(() => {
    // resizeTick 本身不参与计算：它是「侧栏开合 / 窗口尺寸变化」之后让这里重算一次的信号
    void resizeTick;
    if (pageDims.length === 0) return 1;
    const maxWidth = Math.max(...pageDims.map((dims) => dims.width));
    const maxHeight = Math.max(...pageDims.map((dims) => dims.height));
    const rotated = rotation % 180 !== 0;
    const boxWidth = rotated ? maxHeight : maxWidth;
    const boxHeight = rotated ? maxWidth : maxHeight;
    const availableWidth = Math.max((scrollEl?.clientWidth ?? 960) - 48, 240);
    const availableHeight = Math.max((scrollEl?.clientHeight ?? 720) - 48, 240);
    const columns = mode === "paged" && spread ? 2 : 1;
    const widthFit = availableWidth / (boxWidth * columns + (columns - 1) * PAGE_GAP);
    // 「适合页面」同时受宽、高约束：只按宽度铺满时，A4 竖版页面会比阅读区高 40~60px，
    // 页码与页脚落在初始视口外（实测 1440 下页面高 696 / 区域高 652）。
    const fit = fitMode === "width" ? widthFit : Math.min(widthFit, availableHeight / boxHeight);
    return Math.min(4, Math.max(0.2, fit * zoom));
  }, [pageDims, rotation, mode, spread, fitMode, zoom, scrollEl, resizeTick]);

  const scrollToPage = useCallback(
    (target: number) => {
      if (!scrollEl) return;
      if (mode === "continuous") {
        const element = pageEls.current.get(target);
        if (element) {
          scrollEl.scrollTop +=
            element.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - 8;
        }
      } else {
        scrollEl.scrollTop = 0;
        scrollEl.scrollLeft = 0;
      }
    },
    [mode, scrollEl],
  );

  const goToPage = useCallback(
    (next: number) => {
      if (!Number.isFinite(next)) return;
      const clamped = Math.max(1, Math.min(totalPages, Math.trunc(next)));
      if (clamped === pageRef.current) {
        scrollToPage(clamped);
        return;
      }
      pendingScroll.current = true;
      setPage(clamped);
    },
    [scrollToPage, totalPages],
  );

  useEffect(() => {
    if (!pendingScroll.current) return;
    pendingScroll.current = false;
    scrollToPage(page);
  }, [page, scrollToPage]);

  // 连续滚动：滚到哪页算哪页（滚动自己触发的页码变化不能再反向滚动）
  useEffect(() => {
    if (mode !== "continuous" || !scrollEl) return;
    let frame = 0;
    const onScroll = () => {
      setSelection(null);
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const bounds = scrollEl.getBoundingClientRect();
        const probe = bounds.top + bounds.height * 0.35;
        let current = 1;
        for (const number of [...pageEls.current.keys()].sort((a, b) => a - b)) {
          const element = pageEls.current.get(number);
          if (element && element.getBoundingClientRect().top <= probe) current = number;
        }
        if (current !== pageRef.current) setPage(current);
      });
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scrollEl.removeEventListener("scroll", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [mode, scrollEl]);

  /* ----------------------------- 进度 ----------------------------- */

  // 停留 1.2s 后把页码写回进度（翻页过程中不逐页写库）；失败要告诉用户，不能静默吞掉。
  //
  // 顺带把状态和进度联动起来（2026-12-07 用户选「自动转在读 + 末页提示」）：
  // - 真的翻过第 1 页（page ≥ 2）后，未读 / 待读自动改成在读 —— 只打开第一页看一眼
  //   不算「在读」，所以不夹带状态；
  // - 读到最后一页且还不是已读 / 已略读时，提示一次「标记为已读？」（不自动改）。
  useEffect(() => {
    if (!pdf || lastSavedPage.current === page) return;
    const timer = window.setTimeout(() => {
      lastSavedPage.current = page;
      const patch: Record<string, unknown> = { progress_page: page };
      const current = statusRef.current;
      const autoReading = page >= 2 && (current === "unread" || current === "queued");
      if (autoReading) patch.status = "reading";
      patchJson(`/papers/${paper.id}/state`, patch)
        .then(() => {
          if (autoReading) statusRef.current = "reading";
          const last = pdf.numPages;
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
  }, [page, pdf, paper.id, t]);

  /* ----------------------------- 批注 ----------------------------- */

  const annotationsByPage = useMemo(() => {
    const grouped = new Map<number, Annotation[]>();
    for (const item of annotations) {
      const list = grouped.get(item.page);
      if (list) list.push(item);
      else grouped.set(item.page, [item]);
    }
    return grouped;
  }, [annotations]);

  const createHighlight = async ({
    color,
    comment,
  }: {
    color: AnnotationColor;
    comment?: string;
  }) => {
    if (!selection) return;
    setAnnotationBusy(true);
    try {
      const created = await postJson<Annotation>(`/papers/${paper.id}/annotations`, {
        pdfFileId: file.id,
        page: selection.page,
        rects: selection.rects,
        quote: selection.quote,
        color,
        ...(comment ? { comment } : {}),
      });
      setAnnotations((previous) => [...previous, created]);
      setSelection(null);
      window.getSelection()?.removeAllRanges();
    } catch (caught) {
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setAnnotationBusy(false);
    }
  };

  const updateAnnotation = async (
    id: string,
    patch: { color?: AnnotationColor; comment?: string },
  ) => {
    setAnnotationBusy(true);
    try {
      const updated = await patchJson<Annotation>(`/annotations/${id}`, patch);
      setAnnotations((previous) => previous.map((item) => (item.id === id ? updated : item)));
      setEditing((current) =>
        current && current.annotation.id === id ? { ...current, annotation: updated } : current,
      );
    } catch (caught) {
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setAnnotationBusy(false);
    }
  };

  const removeAnnotation = async (id: string) => {
    setAnnotationBusy(true);
    try {
      await deleteJson(`/annotations/${id}`);
      setAnnotations((previous) => previous.filter((item) => item.id !== id));
      setEditing(null);
    } catch (caught) {
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setAnnotationBusy(false);
    }
  };

  /* ----------------------------- 搜索 ----------------------------- */

  const openPanel = useCallback(
    (next: PanelTab) => {
      setTab(next);
      setPanelOpen(true);
      setDrawerOpen(true);
      updatePrefs({ tab: next, panel: true });
    },
    [updatePrefs],
  );

  const focusSearch = useCallback(() => {
    openPanel("search");
    window.requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [openPanel]);

  const runSearch = useCallback(async () => {
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearching(true);
    setSearchError(null);
    openPanel("search");
    // 页内高亮与上/下一个靠客户端在 PDF 文本里数出来的匹配；
    // 后端全文检索只负责给带上下文的片段列表（扫描件没有文本层时它仍然有用）。
    let found: TextMatch[] = [];
    if (pdf) {
      try {
        found = await findDocumentMatches(pdf, trimmed);
      } catch {
        found = [];
      }
    }
    setSubmitted(trimmed);
    setMatches(found);
    setActiveMatch(found.length > 0 ? 0 : -1);
    if (found.length > 0) goToPage(found[0].page);
    try {
      const result = await libraryApi<FulltextSearch>(
        `/files/${file.id}/search?q=${encodeURIComponent(trimmed)}&limit=50`,
      );
      setHits(result.hits ?? []);
    } catch (caught) {
      setHits([]);
      setSearchError(caught);
    } finally {
      setSearched(true);
      setSearching(false);
    }
  }, [file.id, goToPage, openPanel, pdf, query]);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (matches.length === 0) return;
      const next = (activeMatch + delta + matches.length) % matches.length;
      setActiveMatch(next);
      goToPage(matches[next].page);
    },
    [activeMatch, goToPage, matches],
  );

  const selectHit = useCallback(
    (hit: FulltextSearch["hits"][number]) => {
      // /files/{id}/search 的命中都带页码；类型上 page 可为 null
      // （全文检索的网页命中没有页码），这里防御一下即可
      if (hit.page == null) return;
      goToPage(hit.page);
      const index = matches.findIndex((match) => match.page === hit.page);
      if (index >= 0) setActiveMatch(index);
    },
    [goToPage, matches],
  );

  /* ----------------------------- 视图动作 ----------------------------- */

  const changeMode = useCallback(
    (next: ReaderMode) => {
      setMode(next);
      updatePrefs({ mode: next });
    },
    [updatePrefs],
  );

  const changeFit = useCallback(
    (next: FitMode) => {
      setFitMode(next);
      updatePrefs({ fit: next });
    },
    [updatePrefs],
  );

  const zoomBy = useCallback(
    (direction: number) => {
      const next = Math.min(
        ZOOM_MAX,
        Math.max(ZOOM_MIN, Number((zoom + direction * ZOOM_STEP).toFixed(2))),
      );
      setZoom(next);
      updatePrefs({ zoom: next });
    },
    [updatePrefs, zoom],
  );

  const resetZoom = useCallback(() => {
    setZoom(1);
    updatePrefs({ zoom: 1 });
  }, [updatePrefs]);

  const toggleSpread = useCallback(() => {
    setSpread(!spread);
    updatePrefs({ spread: !spread });
  }, [spread, updatePrefs]);

  const toggleInvert = useCallback(() => {
    setInverted(!inverted);
    updatePrefs({ invert: !inverted });
  }, [inverted, updatePrefs]);

  const changeTab = useCallback(
    (next: PanelTab) => {
      setTab(next);
      updatePrefs({ tab: next });
    },
    [updatePrefs],
  );

  const rotate = useCallback(() => setRotation((value) => (value + 90) % 360), []);

  const toggleFullscreen = useCallback(() => {
    const element = rootRef.current;
    if (!element) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void element.requestFullscreen?.().catch(() => {});
  }, []);

  const togglePanel = useCallback(() => {
    if (narrow) {
      setDrawerOpen((value) => !value);
      return;
    }
    const next = !panelOpen;
    setPanelOpen(next);
    updatePrefs({ panel: next });
  }, [narrow, panelOpen, updatePrefs]);

  /**
   * 打印走浏览器自带的 PDF 打印（画布打印出来是糊的）。
   *
   * 先把 PDF 取成 blob 再塞进 iframe：直接拿 contentUrl 当 iframe 地址时，响应头里的
   * `Content-Security-Policy: sandbox`（代理层给 PDF 加的）会把内嵌查看器的脚本掐掉，
   * 打印调用落在空白文档上。blob URL 没有响应头，查看器正常渲染。
   */
  const printPdf = useCallback(async () => {
    let url: string | null = null;
    try {
      const response = await fetch(contentUrl, { credentials: "same-origin" });
      if (!response.ok) throw new Error(String(response.status));
      url = URL.createObjectURL(await response.blob());
      const frame = document.createElement("iframe");
      frame.title = t("readerPrint");
      frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
      frame.onload = () => {
        try {
          frame.contentWindow?.focus();
          frame.contentWindow?.print();
        } catch {
          toast.add({ title: t("readerPrintFailed"), type: "error" });
        }
        window.setTimeout(() => {
          frame.remove();
          if (url) URL.revokeObjectURL(url);
        }, 60_000);
      };
      frame.src = url;
      document.body.append(frame);
    } catch {
      if (url) URL.revokeObjectURL(url);
      toast.add({ title: t("readerPrintFailed"), type: "error" });
    }
  }, [contentUrl, t]);

  const commitPageDraft = useCallback(() => {
    if (pageDraft === null) return;
    const value = Number(pageDraft);
    setPageDraft(null);
    if (pageDraft.trim() !== "" && Number.isFinite(value) && value >= 1) goToPage(value);
  }, [goToPage, pageDraft]);

  const retry = () => {
    setPdf(null);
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

  const registerPage = useCallback((pageNumber: number, element: HTMLDivElement | null) => {
    if (element) pageEls.current.set(pageNumber, element);
    else pageEls.current.delete(pageNumber);
  }, []);

  const handleSelection = useCallback((next: PageSelection) => {
    setSelection(next);
    setEditing(null);
  }, []);

  const handleAnnotationClick = useCallback(
    (annotation: Annotation, point: { x: number; y: number }) => {
      setEditing({ annotation, point });
      setSelection(null);
    },
    [],
  );

  const handleRenderError = useCallback((error: unknown) => setRenderError(error), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const typing =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target instanceof HTMLInputElement ||
          event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLSelectElement);
      // Ctrl/Cmd+F：站内全文搜索，而不是浏览器自己的页内查找（画布上找不到字）
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        focusSearch();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (typing) return;
      const step = mode === "paged" && spread ? 2 : 1;
      switch (event.key) {
        case "ArrowLeft":
        case "PageUp":
          goToPage(pageRef.current - step);
          break;
        case "ArrowRight":
        case "PageDown":
          goToPage(pageRef.current + step);
          break;
        case "Home":
          goToPage(1);
          break;
        case "End":
          goToPage(totalPages);
          break;
        case "+":
        case "=":
          zoomBy(1);
          break;
        case "-":
        case "_":
          zoomBy(-1);
          break;
        case "0":
          resetZoom();
          break;
        case "f":
          changeFit("width");
          break;
        case "F":
          toggleFullscreen();
          break;
        case "d":
          toggleSpread();
          break;
        case "i":
          toggleInvert();
          break;
        case "r":
          rotate();
          break;
        case "/":
          focusSearch();
          break;
        case "Escape":
          // 全屏时 Esc 归浏览器（退出全屏），不拦
          if (document.fullscreenElement) return;
          if (editing) setEditing(null);
          else if (selection) setSelection(null);
          else if (drawerOpen) setDrawerOpen(false);
          else if (panelOpen) {
            setPanelOpen(false);
            updatePrefs({ panel: false });
          } else return;
          break;
        default:
          return;
      }
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    changeFit,
    drawerOpen,
    editing,
    focusSearch,
    goToPage,
    mode,
    panelOpen,
    resetZoom,
    rotate,
    selection,
    spread,
    toggleFullscreen,
    toggleInvert,
    toggleSpread,
    totalPages,
    updatePrefs,
    zoomBy,
  ]);

  /* ----------------------------- 渲染 ----------------------------- */

  const spreadPages = (
    mode === "paged" && spread
      ? [page, ...(page + 1 <= totalPages ? [page + 1] : [])]
      : [page]
  ).filter((pageNumber) => pageDims[pageNumber - 1] !== undefined);

  // 高度按 -6rem 算：站点页头 h-14（3.5rem + 1px 边框）+ 阅读器外壳的 pt-4（1rem）
  // + pb-6（1.5rem）= 6rem。旧版的 -11rem 是按「页头 + 概览条 + 侧栏」的旧外壳调的，
  // 现在那些都不渲染了；-6rem 让阅读器正好落在首屏内，页面不需要滚动第二遍。
  return (
    <div
      ref={rootRef}
      className={cn(
        "flex flex-col overflow-hidden bg-card",
        fullscreen
          ? "h-screen"
          : "h-[calc(100svh-6rem)] min-h-[26rem] rounded-xl border",
      )}
    >
      <ReaderToolbar
        title={paper.title}
        backHref={backHref}
        page={page}
        totalPages={totalPages}
        pageDraft={pageDraft}
        onPageDraftChange={setPageDraft}
        onCommitPageDraft={commitPageDraft}
        onCancelPageDraft={() => setPageDraft(null)}
        onStepPage={(delta) => goToPage(page + delta)}
        zoom={zoom}
        zoomMin={ZOOM_MIN}
        zoomMax={ZOOM_MAX}
        onZoom={zoomBy}
        onZoomReset={resetZoom}
        fit={fitMode}
        onFit={changeFit}
        mode={mode}
        onMode={changeMode}
        spread={spread}
        onSpread={toggleSpread}
        onRotate={rotate}
        inverted={inverted}
        onInvert={toggleInvert}
        onOpenSearch={focusSearch}
        panelOpen={narrow ? drawerOpen : panelOpen}
        annotationCount={annotations.length}
        onTogglePanel={togglePanel}
        fullscreen={fullscreen}
        onFullscreen={toggleFullscreen}
        onPrint={printPdf}
        contentUrl={contentUrl}
      />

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
          style={{ width: `${pdf ? (page / totalPages) * 100 : 0}%` }}
        />
      </div>

      <div className="relative flex min-h-0 flex-1">
        <div
          ref={setScrollEl}
          className="relative flex min-w-0 flex-1 justify-center overflow-auto bg-muted/30 p-4"
        >
          {loading ? (
            <div className="my-auto w-full max-w-md">
              <LibraryEmpty
                className="border-0"
                icon={<Loader2 className="animate-spin" />}
                title={t("readerLoading")}
              />
            </div>
          ) : loadError || renderError ? (
            <div className="my-auto w-full max-w-md">
              <LibraryError
                className="border-0"
                icon={loadError ? <FileWarning /> : <CloudOff />}
                title={t("readerLoadFailed")}
                description={errorText(loadError ?? renderError, t)}
                detail={errorDetail(loadError ?? renderError)}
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
          ) : pdf ? (
            mode === "continuous" ? (
              <div className="flex flex-col items-center gap-4">
                {pageDims.map((dims, index) => (
                  <PageView
                    key={index + 1}
                    pdf={pdf}
                    pageNumber={index + 1}
                    dims={dims}
                    scale={scale}
                    rotation={rotation}
                    inverted={inverted}
                    eager={false}
                    scrollRoot={scrollEl}
                    annotations={annotationsByPage.get(index + 1) ?? []}
                    activeAnnotationId={editing?.annotation.id ?? null}
                    query={submitted}
                    activeMatchOrdinal={
                      activeMatch >= 0 && matches[activeMatch]?.page === index + 1
                        ? matches[activeMatch].ordinal
                        : null
                    }
                    onSelection={handleSelection}
                    onAnnotationClick={handleAnnotationClick}
                    onRegister={registerPage}
                    onRenderError={handleRenderError}
                  />
                ))}
              </div>
            ) : (
              /* my-auto：内容小于容器时垂直居中，放大超出时自动归零，顶部仍可滚到
                 （flex 的 items-center + overflow 会把超出部分的上缘裁掉） */
              <div className="my-auto flex items-start gap-4">
                {spreadPages.map((pageNumber) => (
                  <PageView
                    key={pageNumber}
                    pdf={pdf}
                    pageNumber={pageNumber}
                    dims={pageDims[pageNumber - 1]}
                    scale={scale}
                    rotation={rotation}
                    inverted={inverted}
                    eager
                    scrollRoot={scrollEl}
                    annotations={annotationsByPage.get(pageNumber) ?? []}
                    activeAnnotationId={editing?.annotation.id ?? null}
                    query={submitted}
                    activeMatchOrdinal={
                      activeMatch >= 0 && matches[activeMatch]?.page === pageNumber
                        ? matches[activeMatch].ordinal
                        : null
                    }
                    onSelection={handleSelection}
                    onAnnotationClick={handleAnnotationClick}
                    onRegister={registerPage}
                    onRenderError={handleRenderError}
                  />
                ))}
              </div>
            )
          ) : null}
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
          <ReaderPanel
            tab={tab}
            onTabChange={changeTab}
            onClose={() => setDrawerOpen(false)}
            pdf={pdf}
            pageDims={pageDims}
            currentPage={page}
            onGoToPage={goToPage}
            outline={outline}
            outlineLoading={outlineLoading}
            outlineError={outlineError}
            onRetryOutline={retryOutline}
            annotations={annotations}
            annotationsLoading={annotationsLoading}
            annotationsError={annotationsError}
            activeAnnotationId={editing?.annotation.id ?? null}
            onSelectAnnotation={(annotation) => {
              goToPage(annotation.page);
              setEditing(null);
            }}
            search={{
              query,
              onQueryChange: setQuery,
              onSubmit: () => void runSearch(),
              searching,
              searched,
              error: searchError,
              hits,
              matchCount: matches.length,
              activeIndex: activeMatch,
              onStep: stepMatch,
              onSelectHit: selectHit,
            }}
            searchInputRef={searchInputRef}
            onNavigate={() => setDrawerOpen(false)}
          />
        </aside>
      </div>

      {selection && (
        <SelectionBar
          selection={selection}
          busy={annotationBusy}
          onCreate={(input) => void createHighlight(input)}
          onDismiss={() => setSelection(null)}
        />
      )}
      {editing && (
        <AnnotationEditor
          annotation={editing.annotation}
          point={editing.point}
          busy={annotationBusy}
          onColor={(color) => void updateAnnotation(editing.annotation.id, { color })}
          onComment={(comment) => void updateAnnotation(editing.annotation.id, { comment })}
          onDelete={() => void removeAnnotation(editing.annotation.id)}
          onDismiss={() => setEditing(null)}
        />
      )}
    </div>
  );
}
