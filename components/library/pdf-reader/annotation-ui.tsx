"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Check, Loader2, MessageSquarePlus, Trash2, X } from "lucide-react";

import { buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { Annotation } from "@/lib/library/types";
import { cn } from "@/lib/utils";

import { ANNOTATION_COLORS, swatchClass, type AnnotationColor } from "./annotation-colors";
import type { PageSelection } from "./page-view";

/**
 * 浮动条用 fixed 定位（client 坐标）：阅读区是可滚动容器，absolute 会被滚走。
 * 左右夹在视口内；选区工具条默认在选区上方（不挡刚选中的字），批注编辑条默认在
 * 点击处下方（不挡工具栏）——上方或下方放不下时翻到另一侧。
 */
function anchoredStyle(
  x: number,
  y: number,
  bottom: number,
  preferBelow = false,
): React.CSSProperties {
  const half = 150;
  const left = Math.max(half, Math.min(window.innerWidth - half, x));
  const placeBelow = preferBelow
    ? window.innerHeight - bottom >= 320
    : y < 96;
  if (placeBelow) return { left, top: bottom + 8, transform: "translateX(-50%)" };
  return { left, top: y - 8, transform: "translate(-50%, -100%)" };
}

/** 点到浮动条外面就收起（Esc 由阅读器统一处理） */
function useDismissOnOutside(onDismiss: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (ref.current?.contains(event.target as Node)) return;
      onDismiss();
    };
    // 捕获阶段：页面自己的 pointerup 处理选区，这里只管「点在外面」
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onDismiss]);
  return ref;
}

function Swatches({
  selected,
  disabled,
  onPick,
}: {
  selected: string | null;
  disabled?: boolean;
  onPick: (color: AnnotationColor) => void;
}) {
  const t = useTranslations("library");
  return (
    <div className="flex items-center gap-1.5">
      {ANNOTATION_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          disabled={disabled}
          onClick={() => onPick(color)}
          aria-label={t(`readerColor${color[0].toUpperCase()}${color.slice(1)}`)}
          title={t(`readerColor${color[0].toUpperCase()}${color.slice(1)}`)}
          className={cn(
            "size-6 rounded-full border border-black/15 transition-transform hover:scale-110 disabled:opacity-50",
            swatchClass[color],
            selected === color && "ring-2 ring-foreground ring-offset-1 ring-offset-popover",
          )}
        />
      ))}
    </div>
  );
}

/** 选中文字后浮出来的工具条：点色块直接高亮，也可以先写备注再保存 */
export function SelectionBar({
  selection,
  busy,
  onCreate,
  onDismiss,
}: {
  selection: PageSelection;
  busy: boolean;
  onCreate: (input: { color: AnnotationColor; comment?: string }) => void;
  onDismiss: () => void;
}) {
  const t = useTranslations("library");
  const ref = useDismissOnOutside(onDismiss);
  const [noteOpen, setNoteOpen] = useState(false);
  const [color, setColor] = useState<AnnotationColor>("yellow");
  const [note, setNote] = useState("");

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label={t("readerHighlight")}
      style={anchoredStyle(selection.x, selection.y, selection.bottom)}
      className="fixed z-50 flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-2 rounded-xl border bg-popover p-2 shadow-lg"
    >
      <div className="flex items-center justify-between gap-2">
        {noteOpen ? (
          <Swatches selected={color} disabled={busy} onPick={setColor} />
        ) : (
          <Swatches
            selected={null}
            disabled={busy}
            onPick={(picked) => onCreate({ color: picked })}
          />
        )}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            data-slot="button"
            onClick={() => setNoteOpen((value) => !value)}
            aria-pressed={noteOpen}
            aria-label={t("readerAddNote")}
            title={t("readerAddNote")}
            className={cn(
              buttonVariants({ variant: "ghost", size: "icon" }),
              "text-muted-foreground hover:text-foreground",
              noteOpen && "bg-muted text-foreground",
            )}
          >
            <MessageSquarePlus className="size-4" />
          </button>
          <button
            type="button"
            data-slot="button"
            onClick={onDismiss}
            aria-label={t("close")}
            title={t("close")}
            className={cn(
              buttonVariants({ variant: "ghost", size: "icon" }),
              "text-muted-foreground hover:text-foreground",
            )}
          >
            <X className="size-4" />
          </button>
        </div>
      </div>
      {noteOpen && (
        <div className="flex flex-col gap-1.5">
          <Textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t("readerNotePlaceholder")}
            aria-label={t("readerNote")}
            rows={2}
            autoFocus
            className="text-xs"
          />
          <div className="flex justify-end">
            <button
              type="button"
              data-slot="button"
              disabled={busy}
              onClick={() => onCreate({ color, comment: note.trim() })}
              className={buttonVariants({ variant: "default", size: "sm" })}
            >
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
              {t("readerSaveHighlight")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 点已有高亮后浮出来的编辑条：改色 / 备注 / 删除 */
export function AnnotationEditor({
  annotation,
  point,
  busy,
  onColor,
  onComment,
  onDelete,
  onDismiss,
}: {
  annotation: Annotation;
  point: { x: number; y: number };
  busy: boolean;
  onColor: (color: AnnotationColor) => void;
  onComment: (comment: string) => void;
  onDelete: () => void;
  onDismiss: () => void;
}) {
  const t = useTranslations("library");
  const ref = useDismissOnOutside(onDismiss);
  const [comment, setComment] = useState(annotation.comment ?? "");
  const dirty = comment.trim() !== (annotation.comment ?? "");

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t("readerHighlight")}
      style={anchoredStyle(point.x, point.y, point.y, true)}
      className="fixed z-50 flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-2 rounded-xl border bg-popover p-2.5 shadow-lg"
    >
      <p className="line-clamp-3 text-xs text-muted-foreground">“{annotation.quote}”</p>
      <div className="flex items-center justify-between gap-2">
        <Swatches selected={annotation.color} disabled={busy} onPick={onColor} />
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            data-slot="button"
            disabled={busy}
            onClick={onDelete}
            aria-label={t("readerDelete")}
            title={t("readerDelete")}
            className={cn(
              buttonVariants({ variant: "ghost", size: "icon" }),
              "text-muted-foreground hover:text-destructive",
            )}
          >
            <Trash2 className="size-4" />
          </button>
          <button
            type="button"
            data-slot="button"
            onClick={onDismiss}
            aria-label={t("close")}
            title={t("close")}
            className={cn(
              buttonVariants({ variant: "ghost", size: "icon" }),
              "text-muted-foreground hover:text-foreground",
            )}
          >
            <X className="size-4" />
          </button>
        </div>
      </div>
      <Textarea
        value={comment}
        onChange={(event) => setComment(event.target.value)}
        placeholder={t("readerNotePlaceholder")}
        aria-label={t("readerNote")}
        rows={2}
        className="text-xs"
      />
      <div className="flex justify-end">
        <button
          type="button"
          data-slot="button"
          disabled={busy || !dirty}
          onClick={() => onComment(comment.trim())}
          className={buttonVariants({ variant: "default", size: "sm" })}
        >
          {busy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
          {t("readerSave")}
        </button>
      </div>
    </div>
  );
}
