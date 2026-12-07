"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";

import { CONTAINER, CONTAINER_WIDE, isLibraryPath } from "@/lib/layout/container";
import { cn } from "@/lib/utils";

/**
 * 顶栏的内容列。默认用站内标准列（`max-w-6xl`）；在文献库路由下换成宽列，
 * 让 logo / 导航与文献库内容的左右缘对齐——否则宽屏上 logo 会比内容左缘
 * 往里缩几百像素，看起来像两个不同的版式叠在一起。
 *
 * children 仍是服务端渲染的（只把容器换成客户端组件，props 不跨边界传函数）。
 */
export function HeaderContainer({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <div className={cn("flex h-14 items-center justify-between gap-4", isLibraryPath(pathname) ? CONTAINER_WIDE : CONTAINER)}>
      {children}
    </div>
  );
}
