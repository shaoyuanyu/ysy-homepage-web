"use client";

import { createContext, type ReactNode, useContext } from "react";

/** 三个管理弹窗（项目 / 视图 / 调研工作区）由外壳持有开关状态，页面里的触发器经 context 打开。 */
export type ManageKind = "projects" | "views" | "workspaces";

const LibraryManageContext = createContext<((kind: ManageKind) => void) | null>(null);

export function LibraryManageProvider({
  openManage,
  children,
}: {
  openManage: (kind: ManageKind) => void;
  children: ReactNode;
}) {
  return <LibraryManageContext value={openManage}>{children}</LibraryManageContext>;
}

/** 打开管理弹窗（服务端组件里用 `<ManageTrigger>`，客户端组件里直接调这个）。 */
export function useLibraryManage(): (kind: ManageKind) => void {
  const open = useContext(LibraryManageContext);
  if (!open) throw new Error("useLibraryManage must be used inside LibraryManageProvider");
  return open;
}

/** 服务端组件里的文字触发器（列表页「管理项目」、归类弹窗里的「管理项目」）。 */
export function ManageTrigger({
  kind,
  className,
  children,
}: {
  kind: ManageKind;
  className?: string;
  children: ReactNode;
}) {
  const openManage = useLibraryManage();
  return (
    <button type="button" onClick={() => openManage(kind)} className={className}>
      {children}
    </button>
  );
}
