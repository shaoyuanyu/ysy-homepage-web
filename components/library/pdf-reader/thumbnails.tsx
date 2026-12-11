"use client";

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";

import { cn } from "@/lib/utils";

import type { PageDims } from "./pdfjs";

const THUMB_WIDTH = 104;

interface ThumbnailProps {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  dims: PageDims;
  active: boolean;
  onSelect: (pageNumber: number) => void;
}

function Thumbnail({ pdf, pageNumber, dims, active, onSelect }: ThumbnailProps) {
  const holderRef = useRef<HTMLButtonElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const element = holderRef.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setVisible(entry.isIntersecting);
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !visible) return;
    let cancelled = false;
    let task: { cancel: () => void; promise: Promise<unknown> } | null = null;
    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: THUMB_WIDTH / dims.width });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        const context = canvas.getContext("2d");
        if (!context) return;
        task = page.render({
          canvas,
          canvasContext: context,
          viewport,
          transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
        });
        await task.promise;
      } catch {
        // 缩略图渲染失败只是这一格空白，不值得打扰用户
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, pageNumber, dims.width, visible]);

  const width = Math.max(1, Math.floor(dims.width * (THUMB_WIDTH / dims.width)));
  const height = Math.max(1, Math.floor(dims.height * (THUMB_WIDTH / dims.width)));

  return (
    <button
      ref={holderRef}
      type="button"
      data-thumbnail={pageNumber}
      onClick={() => onSelect(pageNumber)}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex flex-col items-center gap-1 rounded-lg p-1 transition-colors hover:bg-accent",
        active && "bg-accent",
      )}
    >
      <span
        className={cn(
          "overflow-hidden rounded border bg-white",
          active && "ring-2 ring-foreground",
        )}
      >
        <canvas ref={canvasRef} style={{ width, height }} className="block" />
      </span>
      <span className="text-xs tabular-nums text-muted-foreground">{pageNumber}</span>
    </button>
  );
}

/**
 * 缩略图导航：每格懒渲染（滚进视口才画），当前页高亮。
 * 当前页变化时只滚**面板自己**的滚动容器（`scrollIntoView` 会连带滚页面）。
 */
export function Thumbnails({
  pdf,
  pageDims,
  currentPage,
  onSelect,
  containerRef,
}: {
  pdf: PDFDocumentProxy;
  pageDims: PageDims[];
  currentPage: number;
  onSelect: (pageNumber: number) => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
}) {
  useEffect(() => {
    const container = containerRef.current;
    const active = container?.querySelector<HTMLElement>(`[data-thumbnail="${currentPage}"]`);
    if (!container || !active) return;
    const top = active.offsetTop;
    const bottom = top + active.offsetHeight;
    if (top < container.scrollTop || bottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = Math.max(0, top - container.clientHeight / 3);
    }
  }, [containerRef, currentPage]);

  return (
    <div className="grid grid-cols-2 gap-1 p-2">
      {pageDims.map((dims, index) => (
        <Thumbnail
          key={index}
          pdf={pdf}
          pageNumber={index + 1}
          dims={dims}
          active={currentPage === index + 1}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}
