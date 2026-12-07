"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";

import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { GRADE_CHIP_CLASS, TOP_CHIP_CLASS, ccfChipClass, casChipClass } from "@/lib/design/grade";
import { cn } from "@/lib/utils";
import type { PaperSummary } from "@/lib/library/types";

/* ------------------------------------------------------------------ *
 * 页面骨架：面板 / 页头 / 空态 / 错误态 / 徽章 / 元数据表
 *
 * 文献库此前有 3 种标题写法、5 种空态框、4 种错误展示、两种卡片底色
 * （`bg-library-surface` 与 `bg-card/40` 混用）。现在全部收敛到这一份：
 * 面板 = 站内学术数据页（/ccf · /cas · /venues）同款的 `rounded-xl border bg-card`，
 * 空态 = 站内 `Empty` 原语，错误态 = 中性虚线框（绝不用红色报错块）。
 * ------------------------------------------------------------------ */

/** 面板：与 /ccf · /cas · /venues 的学术数据面板同一套几何。 */
export function LibraryPanel({
  title,
  count,
  actions,
  children,
  className,
  bodyClassName,
  headerClassName,
}: {
  title?: ReactNode;
  /** 标题右侧的计数（0 也会显示——面板里的 0 是「确实没有」的信息） */
  count?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  headerClassName?: string;
}) {
  return (
    <section className={cn("overflow-hidden rounded-xl border bg-card", className)}>
      {title !== undefined && (
        <div
          className={cn(
            "flex flex-wrap items-center gap-2 border-b bg-muted/40 px-4 py-2",
            headerClassName,
          )}
        >
          <h3 className="text-sm font-semibold">{title}</h3>
          {count !== undefined && (
            <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
          )}
          {actions && (
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1">{actions}</div>
          )}
        </div>
      )}
      <div className={cn("p-4", bodyClassName)}>{children}</div>
    </section>
  );
}

/**
 * 详情页右栏：**一张卡 + 发丝分隔的小节**，不是一摞带灰头的卡片。
 *
 * 2026-12-07 用户指着右栏截图说「太丑了」：六张 `LibraryPanel` 叠在一起 = 六条灰头
 * 横幅 + 五个 16px 缝隙，其中「集合 / 项目」两张卡各只装一个灰字（未收藏 / 未加入项目），
 * 整栏的视觉重量全花在分隔上。右栏是查证用的次要信息，重量应该落在内容上：
 * 一张卡、分节用 `divide-y`、小节标题降为 12px muted 标签。
 * 主栏（摘要 / 文件 / 批注 / 引用）仍用 `LibraryPanel`——那是要读的正文，灰头是导航。
 */
export function LibraryRail({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("divide-y overflow-hidden rounded-xl border bg-card", className)}>
      {children}
    </div>
  );
}

/** 右栏小节：12px muted 标签 + 内容（`actions` 靠右，用于「+ 添加」这类行内动作）。 */
export function RailSection({
  title,
  count,
  actions,
  children,
  className,
}: {
  title: ReactNode;
  /** 标题右侧的计数（0 也会显示——「确实没有」是信息） */
  count?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("px-4 py-3", className)}>
      <div className="mb-2 flex items-center gap-1.5">
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        {count !== undefined && (
          <span className="text-xs tabular-nums text-muted-foreground/70">{count}</span>
        )}
        {actions && <div className="ml-auto flex min-w-0 items-center gap-1">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** 子页面标题行：列表页与所有管理页共用（原先有 `text-2xl`+色条 / `text-xl` 两种）。 */
export function LibraryPageHeader({
  title,
  description,
  meta,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  /** 标题下方的补充信息（集合描述、项目关联集合……） */
  meta?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="text-2xl font-semibold">{title}</h2>
        {description && (
          <p className="max-w-[64ch] text-sm text-muted-foreground">{description}</p>
        )}
        {meta && <div className="text-xs text-muted-foreground">{meta}</div>}
      </div>
      {actions && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">{actions}</div>
      )}
    </div>
  );
}

/** 统一空态：站内 `Empty` 原语（虚线框 + 灰底图标 + 标题 + 说明 + 可选动作）。 */
export function LibraryEmpty({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <Empty className={cn("border", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {description && <EmptyDescription>{description}</EmptyDescription>}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

/**
 * 统一错误态：**中性**虚线框（云断开 / 问号 / 文件），不是红色报错块。
 * 后端原文只以小号等宽字附在说明下面，便于排查；连接层噪音由调用方过滤。
 */
export function LibraryError({
  icon,
  title,
  description,
  detail,
  action,
  className,
}: {
  icon: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  detail?: string | null;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <Empty className={cn("border", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {description && <EmptyDescription>{description}</EmptyDescription>}
        {detail && (
          <p className="max-w-md break-words font-mono text-xs text-muted-foreground/60">
            {detail}
          </p>
        )}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

/* ----------------------------- 等级徽章 ----------------------------- *
 * 用全站单一事实来源 `lib/design/grade.ts`（/ccf · /cas · /deadlines ·
 * /venues 共用），文献库不再自带一套「A 级用暖色」的私房色板——
 * 那正是「和主站不是一个设计系统」的最直接来源。
 * 暖色（--brand）只留给：当前导航项、选中行、主 CTA。
 * ------------------------------------------------------------------ */

/** CCF 等级徽章：`CCF-A`（未收录返回 null，不打印「—」）。 */
export function CcfBadge({
  level,
  fallback,
  className,
}: {
  level: string | null | undefined;
  /** 等级来自别名/回退匹配而非精确 venue 匹配 —— 只在 title 里说明 */
  fallback?: boolean;
  className?: string;
}) {
  const t = useTranslations("library");
  if (!level) return null;
  return (
    <span
      title={fallback ? `CCF ${level}（${t("gradeFallback")}）` : `CCF ${level}`}
      className={cn(
        GRADE_CHIP_CLASS,
        "font-mono font-semibold",
        ccfChipClass(level),
        className,
      )}
    >
      CCF-{level}
    </span>
  );
}

/**
 * 中科院分区徽章：数字方徽（无前缀，与 CCF 的 `CCF-` 前缀区分）+ Top 荣誉章。
 *
 * ⚠ 文案在本组件里取（`useTranslations`）：客户端组件不能接收服务端传进来的
 * 函数 prop（Next 会直接报 "Functions cannot be passed to Client Components"），
 * 所以调用方只传数据，不传 `zoneLabel` 之类的回调。
 */
export function CasBadge({
  level,
  isTop,
  fallback,
  className,
}: {
  level: string | null | undefined;
  isTop?: boolean;
  fallback?: boolean;
  className?: string;
}) {
  const t = useTranslations("library");
  if (!level) return null;
  const zone = t("casZoneBadge", { zone: level });
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1", className)}>
      <span
        title={fallback ? `${zone}（${t("gradeFallback")}）` : zone}
        className={cn(GRADE_CHIP_CLASS, "font-semibold", casChipClass(level))}
      >
        {zone}
      </span>
      {isTop && (
        <span className={cn(GRADE_CHIP_CLASS, "font-medium", TOP_CHIP_CLASS)}>
          {t("casTop")}
        </span>
      )}
    </span>
  );
}

/** 一篇论文的等级徽章组（列表「发表」列与详情页头共用）。 */
export function GradeBadges({
  paper,
  className,
}: {
  paper: Pick<PaperSummary, "evaluation">;
  className?: string;
}) {
  const { ccf, cas } = paper.evaluation;
  if (!ccf && !cas) return null;
  return (
    <span className={cn("inline-flex flex-wrap items-center gap-1", className)}>
      <CcfBadge level={ccf?.level} fallback={ccf?.fallback} />
      <CasBadge level={cas?.level} isTop={cas?.isTop} fallback={cas?.fallback} />
    </span>
  );
}

/* ----------------------------- 元数据表 ----------------------------- */

/**
 * 左标签 + 左对齐值的定义列表。
 * 长期刊名在窄侧栏里右对齐会碎成参差的锯齿，左对齐 + 定宽标签列才像一张信息表。
 */
export function MetaList({
  rows,
  className,
  labelWidth = "5rem",
}: {
  rows: { label: ReactNode; value: ReactNode; title?: string }[];
  className?: string;
  labelWidth?: string;
}) {
  if (rows.length === 0) return null;
  return (
    <dl
      className={cn("grid items-start gap-x-3 gap-y-1.5 text-xs leading-5", className)}
      style={{ gridTemplateColumns: `${labelWidth} minmax(0,1fr)` }}
    >
      {rows.flatMap((row, index) => [
        <dt key={`k-${index}`} className="text-muted-foreground">
          {row.label}
        </dt>,
        <dd key={`v-${index}`} className="min-w-0 break-words" title={row.title}>
          {row.value}
        </dd>,
      ])}
    </dl>
  );
}

/** 列表骨架：首屏 6 行（与真实行同高，避免内容到位后跳动）。 */
export function TableSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="overflow-hidden rounded-xl border bg-card" aria-hidden>
      <div className="border-b bg-muted/40 px-4 py-2">
        <div className="h-3 w-24 animate-pulse rounded bg-muted" />
      </div>
      <div className="divide-y">
        {Array.from({ length: rows }).map((_, index) => (
          <div key={index} className="flex items-start gap-3 px-4 py-3">
            <div className="mt-1 size-4 shrink-0 animate-pulse rounded bg-muted" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-4 w-3/4 animate-pulse rounded bg-muted" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-muted/70" />
            </div>
            <div className="hidden w-28 shrink-0 space-y-2 sm:block">
              <div className="h-3 w-full animate-pulse rounded bg-muted" />
              <div className="h-3 w-2/3 animate-pulse rounded bg-muted/70" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
