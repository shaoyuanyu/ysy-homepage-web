"use client";

import type { ReactNode } from "react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * 管理弹窗外壳（项目 / 视图 / 调研工作区）：标题 + 一句说明 + 可滚动的正文。
 *
 * 2026-12-07 用户决定「这三个不做单独页面，做成弹窗」：列表短、动作少（新建 / 重命名 / 删除 /
 * 关联集合），不该占一整页；集合保留页面（树形 + 拖拽排序在弹窗里体验差）。
 * 正文自己滚动（`max-h`），弹窗高度不随列表增长；行内再开的子弹窗（编辑 / 关联集合）由 Base UI 叠在上层。
 */
export function ManageDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[min(60svh,32rem)] overflow-y-auto [scrollbar-width:thin]">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
