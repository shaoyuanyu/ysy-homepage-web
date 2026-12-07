"use client";

import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";

/**
 * 管理页列表卡里的内联新建表单：**点「新建」才展开**，不点不占地方。
 *
 * 2026-12-07 用户报管理页「丑」：此前新建表单是一张独立的 320px 卡片（灰头 + 2px 描边输入框
 * + 整条铺满的灰色按钮），和右边稀疏的列表并排，页面重心全在表单上；四个管理页
 * （调研工作区 / 项目 / 视图 / 集合）都是这一套。现在表单收进列表卡顶部：
 * 字段默认 `flex-1` 排成一行，按钮靠右；字段加 `basis-full` 就换到第二行（多字段的集合 / 项目）。
 */
export function InlineCreateForm({
  onSubmit,
  onCancel,
  submitLabel,
  cancelLabel,
  busy,
  disabled,
  error,
  children,
}: {
  onSubmit: () => void;
  onCancel: () => void;
  submitLabel: ReactNode;
  cancelLabel: ReactNode;
  busy?: boolean;
  disabled?: boolean;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      className="mb-1 flex flex-wrap items-start gap-2 border-b pb-3"
    >
      {children}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </Button>
        <Button type="submit" size="sm" disabled={busy || disabled}>
          {submitLabel}
        </Button>
      </div>
      {error && (
        <p role="alert" className="basis-full text-xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
