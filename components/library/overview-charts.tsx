"use client";

import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Bar, BarChart, Cell, Pie, PieChart, XAxis } from "recharts";

import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Link } from "@/lib/i18n/navigation";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ *
 * 总览页的可视化原语。
 *
 * - 真正的图表（环形占比、逐年柱状）用 **shadcn/ui 官方 Charts**
 *   （`components/ui/chart.tsx` + Recharts）：配色走 ChartConfig 注入的
 *   `--color-*`，悬停提示、动画、坐标轴样式都由官方组件统一处理。
 * - 「排行 + 可点进去筛选」的横向条目（会议/集合/标签/工作区…）仍然是
 *   HTML 条：它们是**带链接的列表**，标签是很长的中文，Recharts 的轴标签
 *   会截断、且条形无法各自成为链接。
 * ------------------------------------------------------------------ */

/** 一条横向条：标签 + 轨道 + 数值；整行可点时是链接。 */
export interface BarRowItem {
  key: string;
  label: ReactNode;
  value: number;
  /** 整行链接（按该维度筛选） */
  href?: string;
  /** 填充色（Tailwind bg 类，必须整串静态写出） */
  barClass?: string;
  /** 悬浮说明（完整名称 / 精确占比） */
  title?: string;
}

export function BarRows({
  items,
  total,
  emptyLabel,
  valueLabel,
  labelClass = "w-28",
}: {
  items: BarRowItem[];
  /** 用于算占比与归一化；缺省用最大值 */
  total?: number;
  emptyLabel?: ReactNode;
  /** 数值右侧的单位文案（如「篇」） */
  valueLabel?: string;
  /** 标签列宽度（Tailwind 类）：长名称的卡片（会议/集合/工作区）给宽一点 */
  labelClass?: string;
}) {
  if (items.length === 0) {
    return <p className="text-xs text-muted-foreground">{emptyLabel}</p>;
  }
  const max = Math.max(total ?? 0, ...items.map((item) => item.value), 1);
  const sum = total ?? items.reduce((acc, item) => acc + item.value, 0);
  return (
    <ul className="space-y-2">
      {items.map((item) => {
        const width = `${Math.max(item.value > 0 ? 2 : 0, (item.value / max) * 100)}%`;
        const percent = sum > 0 ? Math.round((item.value / sum) * 100) : 0;
        const body = (
          <>
            {/* 标签最多两行（line-clamp-2）：会议/集合/工作区名很长，单行截断等于没给名字 */}
            <span
              className={cn(
                "shrink-0 line-clamp-2 break-words text-xs leading-4 text-muted-foreground group-hover:text-foreground",
                labelClass,
              )}
            >
              {item.label}
            </span>
            <span className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
              <span
                className={cn("block h-full rounded-full", item.barClass ?? "bg-foreground/55")}
                style={{ width }}
              />
            </span>
            <span className="w-16 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
              {item.value}
              {valueLabel ? ` ${valueLabel}` : ""}
              <span className="ml-1 text-muted-foreground/60">{percent}%</span>
            </span>
          </>
        );
        return (
          <li key={item.key}>
            {item.href ? (
              <Link
                href={item.href}
                title={item.title}
                className="group flex items-center gap-3 rounded-md py-0.5 transition-colors hover:bg-accent/60"
              >
                {body}
              </Link>
            ) : (
              <div className="group flex items-center gap-3 py-0.5" title={item.title}>
                {body}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export interface DonutSegment {
  key: string;
  label: string;
  value: number;
  /** CSS 颜色表达式（`var(--color-amber-500)` 之类），会被 ChartConfig 注入成 `--color-<key>` */
  color: string;
  href?: string;
}

/** 环形占比（shadcn Charts）：图例在右侧，带数值、占比与筛选链接。 */
export function Donut({
  segments,
  total,
  centerLabel,
  emptyLabel,
}: {
  segments: DonutSegment[];
  total: number;
  centerLabel: string;
  emptyLabel?: ReactNode;
}) {
  const router = useRouter();
  const visible = segments.filter((segment) => segment.value > 0);
  if (total === 0 || visible.length === 0) {
    return <p className="text-xs text-muted-foreground">{emptyLabel}</p>;
  }
  const config = Object.fromEntries(
    segments.map((segment) => [segment.key, { label: segment.label, color: segment.color }]),
  ) satisfies ChartConfig;

  return (
    <div className="flex flex-wrap items-center gap-6">
      <ChartContainer config={config} className="aspect-square w-28 shrink-0">
        <PieChart>
          <ChartTooltip content={<ChartTooltipContent hideLabel />} />
          <Pie
            data={visible}
            dataKey="value"
            nameKey="key"
            innerRadius={26}
            outerRadius={44}
            strokeWidth={0}
            // 从 12 点方向顺时针开始，和图例的阅读顺序一致
            startAngle={90}
            endAngle={-270}
            isAnimationActive={false}
            onClick={(entry) => {
              const key = (entry as { key?: string } | undefined)?.key;
              const segment = segments.find((item) => item.key === key);
              if (segment?.href) router.push(segment.href);
            }}
            className="cursor-pointer"
          >
            {visible.map((segment) => (
              <Cell key={segment.key} fill={`var(--color-${segment.key})`} />
            ))}
          </Pie>
        </PieChart>
      </ChartContainer>
      <ul className="min-w-0 flex-1 space-y-1.5">
        {segments.map((segment) => {
          const percent = total > 0 ? Math.round((segment.value / total) * 100) : 0;
          const body = (
            <>
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full"
                style={{ background: segment.color }}
              />
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground group-hover:text-foreground">
                {segment.label}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {segment.value}
                <span className="ml-1 text-muted-foreground/60">{percent}%</span>
              </span>
            </>
          );
          return (
            <li key={segment.key}>
              {segment.href ? (
                <Link
                  href={segment.href}
                  className="group flex items-center gap-2 rounded px-1 py-0.5 hover:bg-accent/60"
                >
                  {body}
                </Link>
              ) : (
                <div className="group flex items-center gap-2 px-1 py-0.5">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
      <span className="sr-only">
        {centerLabel} {total}
      </span>
    </div>
  );
}

/** 逐年柱状图（shadcn Charts）：点柱子跳到该年份的筛选。 */
export function YearBars({
  items,
  emptyLabel,
  valueLabel,
}: {
  items: { key: string; label: string; fullLabel: string; value: number; href?: string }[];
  emptyLabel?: ReactNode;
  valueLabel: string;
}) {
  const router = useRouter();
  if (items.length === 0) {
    return <p className="text-xs text-muted-foreground">{emptyLabel}</p>;
  }
  const config = {
    value: { label: valueLabel, color: "color-mix(in oklab, var(--foreground) 55%, transparent)" },
  } satisfies ChartConfig;

  return (
    <ChartContainer config={config} className="h-40 w-full">
      <BarChart data={items} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
        <XAxis
          dataKey="label"
          tickLine={false}
          axisLine={false}
          tickMargin={6}
          interval="preserveStartEnd"
        />
        <ChartTooltip
          content={<ChartTooltipContent labelFormatter={(_label, payload) => String(payload?.[0]?.payload?.fullLabel ?? "")} />}
        />
        <Bar
          dataKey="value"
          fill="var(--color-value)"
          radius={[3, 3, 0, 0]}
          activeBar={{ fill: "var(--color-brand)" }}
          isAnimationActive={false}
          onClick={(entry) => {
            const href = (entry as { href?: string } | undefined)?.href;
            if (href) router.push(href);
          }}
          className="cursor-pointer"
        />
      </BarChart>
    </ChartContainer>
  );
}

/** 概览页顶部的大数字卡：标签 → 数值 → 补充说明；整卡可点时是筛选入口。 */
export function OverviewTile({
  value,
  label,
  hint,
  href,
  tone,
}: {
  value: ReactNode;
  label: ReactNode;
  hint?: ReactNode;
  href?: string;
  /** 数值色（默认前景色） */
  tone?: string;
}) {
  const body = (
    <>
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className={cn("text-2xl leading-none font-semibold tabular-nums", tone)}>{value}</span>
      {hint && <span className="text-xs text-muted-foreground/80">{hint}</span>}
    </>
  );
  const className =
    "flex flex-col gap-2 rounded-xl border bg-card px-4 py-3 transition-colors hover:bg-accent/40";
  return href ? (
    <Link href={href} className={className}>
      {body}
    </Link>
  ) : (
    <div className={className}>{body}</div>
  );
}
