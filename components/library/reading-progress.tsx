"use client";

import { useTranslations } from "next-intl";

import { StatusDot } from "@/components/library/status-dot";
import { STATUS_STROKE_CLASS } from "@/lib/library/status";
import type { ReadingStatus } from "@/lib/library/types";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ *
 * 阅读状态 + 阅读进度 = 一个视觉单元
 *
 * 2026-12-07 用户报「p.1 的含义太抽象」：原先进度是「文件」列里的 `p.N`——既看不出
 * 读到哪（共几页），也看不出和旁边「在读 / 已读」的关系。改成：
 *
 * - 状态点保留五色语义，外面套一圈**进度弧**（弧长 = 读到第几页 / 共几页）：蓝点 + 40%
 *   的弧 = 在读、读了四成；绿点 + 满圈 = 读完；空心圈 = 未读。
 * - 进度文字从 `p.12` 改成 `12/30 页`，悬浮提示写全「读到第 12 页 / 共 30 页（40%）」。
 * - **画不出比例就不画环**：没有进度、或拿不到总页数（无 PDF / 页数未知）时只留 6px 小点，
 *   文字退回「第 12 页」。空轨道会被读成「读了 0%」，是假信息。
 * - 环占位（16px）始终保留，状态文字在所有行左对齐。
 * ------------------------------------------------------------------ */

const RADIUS = 6.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** 读到第几页 / 共几页 → 0..1；没有进度或总页数未知时返回 null（不画环）。 */
export function progressFraction(
  page: number | null | undefined,
  total: number | null | undefined,
): number | null {
  if (!page || page <= 0) return null;
  if (!total || total <= 0) return null;
  return Math.min(1, Math.max(0, page / total));
}

/** 状态点 + 进度弧。列表状态列、详情操作条、卡片共用。 */
export function StatusGlyph({
  status,
  page,
  total,
  className,
}: {
  status: ReadingStatus | string;
  page: number | null | undefined;
  total: number | null | undefined;
  className?: string;
}) {
  const fraction = progressFraction(page, total);
  return (
    <span className={cn("relative flex size-4 shrink-0 items-center justify-center", className)}>
      {fraction !== null && (
        <svg viewBox="0 0 16 16" aria-hidden className="absolute inset-0 size-full -rotate-90">
          <circle
            cx="8"
            cy="8"
            r={RADIUS}
            fill="none"
            strokeWidth={1.75}
            className="stroke-muted-foreground/20"
          />
          <circle
            cx="8"
            cy="8"
            r={RADIUS}
            fill="none"
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeDasharray={`${CIRCUMFERENCE * fraction} ${CIRCUMFERENCE}`}
            className={STATUS_STROKE_CLASS[status as ReadingStatus] ?? "stroke-muted-foreground/50"}
          />
        </svg>
      )}
      <StatusDot status={status} />
    </span>
  );
}

/** 进度文字：`12/30 页`；总页数未知时退回 `第 12 页`。没有进度时什么都不渲染。 */
export function ProgressLabel({
  page,
  total,
  className,
}: {
  page: number | null | undefined;
  total: number | null | undefined;
  className?: string;
}) {
  const t = useTranslations("library");
  if (!page || page <= 0) return null;
  const known = !!total && total > 0;
  // progress_page 可能来自删过页的旧文件：显示时夹到总页数内
  const shown = known ? Math.min(page, total) : page;
  const percent = known ? Math.round((shown / total) * 100) : 0;
  return (
    <span
      // leading-5：进度行与状态行同为 20px 行盒（见 paper-table 的行距网格）
      className={cn("text-xs leading-5 tabular-nums text-muted-foreground", className)}
      title={
        known
          ? t("readProgressOf", { page: shown, total, percent })
          : t("readProgress", { page: shown })
      }
    >
      {known ? t("progressPages", { page: shown, total }) : t("progressPageOnly", { page: shown })}
    </span>
  );
}
