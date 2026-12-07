"use client";

import { STATUS_DOT_CLASS } from "@/lib/library/status";
import { cn } from "@/lib/utils";
import type { ReadingStatus } from "@/lib/library/types";

/**
 * 阅读状态点。配色常量在 `lib/library/status.ts`（非客户端模块，服务端组件也能读）。
 *
 * 侧栏的状态切片、列表的状态列、详情页操作条共用这一份——原先只有列表有色点，
 * 侧栏与详情各写各的，五个状态在三个地方颜色不一致。
 */
export function StatusDot({
  status,
  className,
}: {
  status: ReadingStatus | string;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        STATUS_DOT_CLASS[status as ReadingStatus] ?? "bg-muted-foreground/40",
        className,
      )}
    />
  );
}
