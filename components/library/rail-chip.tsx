"use client";

import type { ReactNode } from "react";
import { X } from "lucide-react";

import { Link } from "@/lib/i18n/navigation";
import { cn } from "@/lib/utils";

/**
 * 右栏成员 chip：标签 / 集合 / 项目三处共用（2026-12-07 右栏重做时抽出来）。
 *
 * 此前三处各写一份「`bg-muted` 圆角块 + 链接 + X」，问题有三个：
 * ① X 常显，一排 chip 每个都挂一个叉，像一排待办；② 块是 `rounded`（4px）方块，
 * 和站内药丸/圆角体系不一致；③ 块高 24px，塞进右栏 12px 的行里比文字高出一截。
 * 现在：软底（`bg-muted/55`）圆角 6px（与工具栏 chip 同款；本项目 `rounded-md` 实为 8px）、行盒 20px（`text-xs leading-4` + `py-0.5`），
 * X 悬停 / 键盘聚焦才显形（触屏常显）。名称仍不截断——用户自己起的长串要看得全。
 */
export function RailChip({
  href,
  title,
  children,
  removeLabel,
  onRemove,
  disabled,
  busy,
  trailing,
}: {
  href: string;
  title?: string;
  children: ReactNode;
  /** 移除按钮的 aria-label / title（不给 `onRemove` 就没有移除按钮） */
  removeLabel?: string;
  onRemove?: () => void;
  disabled?: boolean;
  busy?: boolean;
  /** 不可移除时的尾部标记（如「经集合」） */
  trailing?: ReactNode;
}) {
  const hasTail = Boolean(onRemove || trailing);
  return (
    <span
      className={cn(
        "group/chip inline-flex max-w-full items-start gap-0.5 rounded-[6px] bg-muted/55 text-xs leading-4 transition-colors hover:bg-muted",
        hasTail ? "pr-0.5" : "pr-1.5",
        busy && "opacity-50",
      )}
    >
      <Link
        href={href}
        title={title}
        className="min-w-0 break-words rounded-l-[6px] px-1.5 py-0.5 hover:underline"
      >
        {children}
      </Link>
      {onRemove ? (
        <button
          type="button"
          disabled={disabled}
          onClick={onRemove}
          aria-label={removeLabel}
          title={removeLabel}
          className="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground/70 opacity-0 transition-opacity hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none group-hover/chip:opacity-100 disabled:pointer-events-none [@media(hover:none)]:opacity-100"
        >
          <X className="size-3" aria-hidden />
        </button>
      ) : (
        trailing
      )}
    </span>
  );
}
