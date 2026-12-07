import type { ReadingStatus } from "@/lib/library/types";

/**
 * 阅读状态的配色（唯一来源）。
 *
 * ⚠ 这个模块**故意不是** `"use client"`：服务端组件从客户端模块里读非组件导出会拿到
 * client reference 代理而不是真实值（2026-12-06 实测：总览页读 `STATUS_COLOR` 全是
 * `undefined`，环形图整圈变灰）。颜色常量放这里，客户端组件再从这儿取。
 */

/**
 * 列表 / 侧栏 / 详情里的状态点（Tailwind 类）。
 * 未读是空心圈（默认态不该抢眼），其余状态才用实色。
 */
export const STATUS_DOT_CLASS: Record<ReadingStatus, string> = {
  unread: "border border-muted-foreground/50 bg-transparent",
  queued: "bg-amber-500",
  reading: "bg-sky-500",
  read: "bg-emerald-500",
  skimmed: "bg-violet-500",
};

/**
 * 状态 → 进度弧的描边色（Tailwind `stroke-*`）。
 *
 * 与状态点同色：进度弧是状态点的「外圈」，不是第二种颜色语言。
 */
export const STATUS_STROKE_CLASS: Record<ReadingStatus, string> = {
  unread: "stroke-muted-foreground/50",
  queued: "stroke-amber-500",
  reading: "stroke-sky-500",
  read: "stroke-emerald-500",
  skimmed: "stroke-violet-500",
};

/**
 * 状态 → CSS 颜色表达式（图表用）。
 *
 * 与状态点同一套色相，但给出的是**颜色值**而不是 Tailwind 类：shadcn Charts 的
 * `ChartConfig` 把它注入成 `--color-<key>`，`Cell` / `Bar` 再 `fill="var(--color-<key>)"`。
 * 未读是 40% 前景灰。
 */
export const STATUS_COLOR: Record<ReadingStatus, string> = {
  unread: "color-mix(in oklab, var(--muted-foreground) 40%, transparent)",
  queued: "var(--color-amber-500)",
  reading: "var(--color-sky-500)",
  read: "var(--color-emerald-500)",
  skimmed: "var(--color-violet-500)",
};
