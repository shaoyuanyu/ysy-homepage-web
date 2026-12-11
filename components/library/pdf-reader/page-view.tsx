"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";

import type { Annotation } from "@/lib/library/types";
import { cn } from "@/lib/utils";

import { highlightFill } from "./annotation-colors";
import {
  clientPointToPage,
  clientRectToPage,
  pageTransform,
  selectionToPageRects,
  type PageRect,
} from "./geometry";
import {
  SEARCH_HIGHLIGHT,
  SEARCH_HIGHLIGHT_ACTIVE,
  registerHighlight,
} from "./highlights";
import { findDomRanges, indexTextNodes, loadPdfjs, type PageDims } from "./pdfjs";

export interface PageSelection {
  page: number;
  rects: PageRect[];
  quote: string;
  /** 选区上沿中点的 client 坐标：浮动工具条据此定位 */
  x: number;
  y: number;
  /** 选区下沿：上方放不下工具条时改放到下面 */
  bottom: number;
}

interface PageViewProps {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  dims: PageDims;
  scale: number;
  /** 0 / 90 / 180 / 270，纯 CSS 旋转（画布、文本层、高亮一起转） */
  rotation: number;
  inverted: boolean;
  /** 翻页模式下恒为 true；连续滚动时由 IntersectionObserver 决定是否渲染 */
  eager: boolean;
  /** 滚动容器：懒渲染的 root，也是「把当前匹配滚进视口」的参照 */
  scrollRoot?: HTMLElement | null;
  annotations: Annotation[];
  activeAnnotationId: string | null;
  /** 页内搜索词（空串 = 不高亮） */
  query: string;
  /** 本页第几处匹配是「当前匹配」（null = 本页没有当前匹配） */
  activeMatchOrdinal: number | null;
  onSelection: (selection: PageSelection) => void;
  onAnnotationClick: (annotation: Annotation, point: { x: number; y: number }) => void;
  onRegister?: (pageNumber: number, element: HTMLDivElement | null) => void;
  onRenderError?: (error: unknown) => void;
}

/**
 * 一页 PDF：画布 + 批注高亮 + 文本层。
 *
 * 文本层是选中文字、页内搜索高亮、点批注的基础；没有它画布只是一张图。
 * 画布与文本层都只在 `active`（翻页模式恒真，连续滚动时进入视口附近）时才渲染，
 * 离开视口就清空——21 页全量画布在 2x 屏上是几百 MB 内存。
 */
export function PageView({
  pdf,
  pageNumber,
  dims,
  scale,
  rotation,
  inverted,
  eager,
  scrollRoot,
  annotations,
  activeAnnotationId,
  query,
  activeMatchOrdinal,
  onSelection,
  onAnnotationClick,
  onRegister,
  onRenderError,
}: PageViewProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(eager);
  const [textReady, setTextReady] = useState(0);
  const active = eager || near;

  const width = Math.max(1, Math.floor(dims.width * scale));
  const height = Math.max(1, Math.floor(dims.height * scale));
  const rotated = rotation % 180 !== 0;

  useEffect(() => {
    onRegister?.(pageNumber, wrapperRef.current);
    return () => onRegister?.(pageNumber, null);
  }, [onRegister, pageNumber]);

  useEffect(() => {
    if (eager) {
      setNear(true);
      return;
    }
    const element = wrapperRef.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setNear(entry.isIntersecting);
      },
      { root: scrollRoot ?? null, rootMargin: "120% 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [eager, scrollRoot]);

  // 画布：按当前缩放重绘；被打断（翻页 / 缩放 / 卸载）是正常路径，不算错误
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!active) {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }
    let cancelled = false;
    let task: { cancel: () => void; promise: Promise<unknown> } | null = null;
    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const context = canvas.getContext("2d");
        if (!context) return;
        task = page.render({
          canvas,
          canvasContext: context,
          viewport,
          transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
        });
        await task.promise;
      } catch (caught) {
        if (cancelled) return;
        if ((caught as { name?: string } | null)?.name === "RenderingCancelledException") return;
        onRenderError?.(caught);
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, pageNumber, scale, active, onRenderError]);

  // 文本层：pdf.js 的 TextLayer 往容器里塞绝对定位的透明 span（尺寸换算靠 globals.css
  // 里的 .pdf-text-layer + 这里的 --total-scale-factor）
  useEffect(() => {
    const container = textRef.current;
    if (!container) return;
    if (!active) {
      container.replaceChildren();
      return;
    }
    let cancelled = false;
    let layer: { cancel: () => void } | null = null;
    (async () => {
      const pdfjs = await loadPdfjs();
      const page = await pdf.getPage(pageNumber);
      if (cancelled) return;
      const viewport = page.getViewport({ scale });
      const content = await page.getTextContent();
      if (cancelled) return;
      container.replaceChildren();
      container.style.setProperty("--total-scale-factor", String(scale));
      container.style.setProperty("--scale-round-x", "1px");
      container.style.setProperty("--scale-round-y", "1px");
      const textLayer = new pdfjs.TextLayer({ textContentSource: content, container, viewport });
      layer = textLayer;
      await textLayer.render();
      if (!cancelled) setTextReady((count) => count + 1);
    })().catch((caught) => {
      if (!cancelled) onRenderError?.(caught);
    });
    return () => {
      cancelled = true;
      layer?.cancel();
      container.replaceChildren();
    };
  }, [pdf, pageNumber, scale, active, onRenderError]);

  // 页内搜索高亮：只在文本层渲染完之后做，DOM 换了就重算
  useEffect(() => {
    const container = textRef.current;
    const trimmed = query.trim();
    if (!container || !trimmed || textReady === 0) return;
    const ranges = findDomRanges(indexTextNodes(container), trimmed);
    if (ranges.length === 0) return;
    const cleanups = [registerHighlight(SEARCH_HIGHLIGHT, ranges)];
    const activeRange = activeMatchOrdinal != null ? ranges[activeMatchOrdinal] : undefined;
    if (activeRange) {
      cleanups.push(registerHighlight(SEARCH_HIGHLIGHT_ACTIVE, [activeRange]));
      const root = scrollRoot;
      if (root) {
        const rect = activeRange.getBoundingClientRect();
        const bounds = root.getBoundingClientRect();
        if (rect.top < bounds.top + 24 || rect.bottom > bounds.bottom - 24) {
          root.scrollTop += rect.top - bounds.top - bounds.height / 3;
        }
      }
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [query, activeMatchOrdinal, textReady, scrollRoot]);

  const handleSelection = useCallback(() => {
    const selection = window.getSelection();
    const inner = innerRef.current;
    const outer = wrapperRef.current;
    const container = textRef.current;
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    if (!inner || !outer || !container) return;
    const range = selection.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) return;
    const boxes = Array.from(range.getClientRects()).map((rect) =>
      clientRectToPage(rect, inner, outer),
    );
    const rects = selectionToPageRects(boxes, width, height);
    if (rects.length === 0) return;
    const bounds = range.getBoundingClientRect();
    onSelection({
      page: pageNumber,
      rects,
      quote: selection.toString().replace(/\s+/g, " ").trim(),
      x: bounds.left + bounds.width / 2,
      y: bounds.top,
      bottom: bounds.bottom,
    });
  }, [height, onSelection, pageNumber, width]);

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    // 有选区时是「选区操作」，不是点批注
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    const inner = innerRef.current;
    const outer = wrapperRef.current;
    if (!inner || !outer || annotations.length === 0) return;
    const point = clientPointToPage(event.clientX, event.clientY, inner, outer);
    const x = point.x / width;
    const y = point.y / height;
    const hit = annotations.find((annotation) =>
      annotation.rects.some(
        (rect) => x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h,
      ),
    );
    if (hit) onAnnotationClick(hit, { x: event.clientX, y: event.clientY });
  };

  return (
    <div
      ref={wrapperRef}
      data-page={pageNumber}
      style={{ width: rotated ? height : width, height: rotated ? width : height }}
      className="relative shrink-0 shadow-lg"
      onPointerUp={handleSelection}
      onKeyUp={handleSelection}
      onClick={handleClick}
    >
      {/* 反色同时作用于画布、批注与文本层：三者必须一起变，否则反色后
          黄高亮会变成与白底同色的「看不见」或与黑字糊在一起。 */}
      <div
        ref={innerRef}
        style={{
          width,
          height,
          transform: pageTransform(rotation, width, height),
          transformOrigin: "top left",
        }}
        className={cn("relative", inverted && "brightness-[.92] invert hue-rotate-180")}
      >
        <canvas ref={canvasRef} style={{ width, height }} className="block bg-white" />
        <div className="pointer-events-none absolute inset-0">
          {annotations.map((annotation) => (
            <div key={annotation.id}>
              {annotation.rects.map((rect, index) => (
                <div
                  key={index}
                  className={cn(
                    "absolute",
                    highlightFill[annotation.color] ?? highlightFill.yellow,
                    annotation.id === activeAnnotationId && "ring-1 ring-foreground/60",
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
        <div ref={textRef} className="pdf-text-layer" />
      </div>
      <span className="pointer-events-none absolute right-2 bottom-2 rounded bg-black/55 px-1.5 py-0.5 text-xs tabular-nums text-white">
        {pageNumber}
      </span>
    </div>
  );
}
