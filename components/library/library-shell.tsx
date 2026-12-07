"use client";

import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  ChartColumn,
  ChevronRight,
  FlaskConical,
  Folder,
  FolderOpen,
  Layers,
  Menu,
  Plus,
  Settings2,
  Star,
  Trash2,
  Upload,
} from "lucide-react";
import { usePathname, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";

import { LibraryOrganizeProvider } from "@/components/library/library-organize-context";
import {
  LibraryManageProvider,
  useLibraryManage,
  type ManageKind,
} from "@/components/library/library-manage-context";
import { ProjectsManageDialog } from "@/components/library/projects-manage-dialog";
import { StatusDot } from "@/components/library/status-dot";
import { ViewsManageDialog } from "@/components/library/views-manage-dialog";
import { WorkspacesManageDialog } from "@/components/library/workspaces-manage-dialog";
import { buttonVariants } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Link } from "@/lib/i18n/navigation";
import type {
  CollectionNode,
  LibraryStats,
  ReadingStatus,
  Meta,
  Project,
  ResearchWorkspace,
  SavedView,
  TagNode,
} from "@/lib/library/types";
import { READING_STATUSES } from "@/lib/library/constants";
import { CONTAINER_WIDE } from "@/lib/layout/container";
import { cn } from "@/lib/utils";

interface LibraryShellProps {
  collections: CollectionNode[];
  views: SavedView[];
  projects: Project[];
  workspaces: ResearchWorkspace[];
  tags: TagNode[];
  meta: Meta | null;
  stats: LibraryStats | null;
  backendError: string | null;
  children: ReactNode;
}

/* ------------------------------------------------------------------ *
 * 侧栏条目
 *
 * 当前项用站内导航同一套高亮（`bg-muted font-medium text-foreground`，
 * 见 components/layout/header-nav-link.tsx）——不再用文献库私房的暖色
 * 竖条；暖色只留给主 CTA。
 * ------------------------------------------------------------------ */
const navItem =
  "flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";
const navItemActive = "bg-muted font-medium text-foreground";
/**
 * 名称型条目（集合 / 项目 / 工作区 / 视图 / 标签）：名字是用户自己起的长串，
 * 单行 `truncate` 会把「2026-12 TEE防御评测」截成「2026-12 TEE防…」。
 * 所以这里**顶对齐 + 最多两行**（`line-clamp-2`），仍放不下才截断，
 * 完整名称由 `title` 悬浮提示兜底。图标与计数都跟第一行对齐。
 */
const navItemWrap =
  "flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";
const navLabel = "min-w-0 flex-1 line-clamp-2 break-words";

function Count({ children }: { children: number | undefined }) {
  // 0 / 未知不显示：侧栏里的「0」既没有信息量，又会和真正有内容的计数混在一起
  if (!children) return null;
  // leading-5：与 text-sm 的行高一致，条目换成两行后计数仍与第一行对齐
  return <span className="ml-auto shrink-0 text-xs leading-5 tabular-nums text-muted-foreground">{children}</span>;
}

function SectionLabel({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-1 flex items-center justify-between gap-2 px-2.5 pt-1">
      <span className="text-xs font-medium text-muted-foreground">{children}</span>
      {action}
    </div>
  );
}

const manageActionClass =
  "rounded p-0.5 text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground";

/** 集合管理仍是独立页面（树形 + 拖拽排序在弹窗里体验差）。 */
function ManageLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} aria-label={label} title={label} className={manageActionClass}>
      <Plus className="size-3.5" />
    </Link>
  );
}

/** 项目 / 视图 / 调研工作区：点开管理弹窗（2026-12-07 由独立页面改成弹窗）。 */
function ManageButton({ kind, label }: { kind: ManageKind; label: string }) {
  const openManage = useLibraryManage();
  return (
    <button
      type="button"
      onClick={() => openManage(kind)}
      aria-label={label}
      title={label}
      className={manageActionClass}
    >
      <Plus className="size-3.5" />
    </button>
  );
}

/** 父标签的 paperCount 只统计直接挂载的论文（线上 `status`/`topic` 直接为 0，子标签却有 12/24），
 *  侧栏按「子树合计」显示，否则父行看起来像空文件夹。 */
function tagPaperTotal(node: TagNode): number {
  return node.paperCount + node.children.reduce((sum, child) => sum + tagPaperTotal(child), 0);
}

/* ----------------------------- 集合树 ----------------------------- */

const collectionRow =
  "group/row relative flex items-start rounded-lg transition-colors hover:bg-accent hover:text-foreground";
const collectionLink = "flex min-w-0 flex-1 items-start gap-2 py-1.5 pr-2.5 pl-1.5";
const collectionChevron =
  "ml-2 flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none";
/** 竖线对齐父级箭头中心：箭头 margin 8px + size 20px / 2 = 18px */
const collectionChildren = "ml-[18px] border-l border-foreground/15";

function CollectionItems({
  nodes,
  activeId,
  collapsedIds,
  onToggle,
  depth = 0,
}: {
  nodes: CollectionNode[];
  activeId: string | null;
  collapsedIds: ReadonlySet<string>;
  onToggle: (id: string) => void;
  depth?: number;
}) {
  const t = useTranslations("library");
  return (
    <>
      {nodes.map((node) => {
        const hasChildren = node.children.length > 0;
        const expanded = hasChildren && !collapsedIds.has(node.id);
        const active = activeId === node.id;
        return (
          <div key={node.id}>
            <div
              className={cn(
                collectionRow,
                depth > 0 ? "text-xs text-muted-foreground" : "text-sm text-muted-foreground",
                active && navItemActive,
              )}
            >
              {hasChildren ? (
                <button
                  type="button"
                  onClick={() => onToggle(node.id)}
                  aria-expanded={expanded}
                  aria-label={t(expanded ? "collapseCollection" : "expandCollection", {
                    name: node.name,
                  })}
                  title={t(expanded ? "collapseCollection" : "expandCollection", {
                    name: node.name,
                  })}
                  className={collectionChevron}
                >
                  <ChevronRight
                    aria-hidden
                    className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
                  />
                </button>
              ) : (
                <span
                  aria-hidden
                  className="ml-2 flex size-5 shrink-0 items-center justify-center text-muted-foreground/60"
                >
                  <Folder className="size-3.5" />
                </span>
              )}
              <Link
                href={`/library?collection=${node.id}`}
                aria-current={active ? "page" : undefined}
                title={node.name}
                className={collectionLink}
              >
                <span className={navLabel}>{node.name}</span>
                <Count>{node.totalCount}</Count>
              </Link>
            </div>
            {expanded && (
              <div className={collectionChildren}>
                <CollectionItems
                  nodes={node.children}
                  activeId={activeId}
                  collapsedIds={collapsedIds}
                  onToggle={onToggle}
                  depth={depth + 1}
                />
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

function TagItems({ nodes, activePath }: { nodes: TagNode[]; activePath: string | null }) {
  return (
    <>
      {nodes.map((node) => (
        <div key={node.id}>
          <Link
            href={`/library?tag=${encodeURIComponent(node.path)}`}
            aria-current={activePath === node.path ? "page" : undefined}
            title={node.path}
            className={cn(navItemWrap, activePath === node.path && navItemActive)}
          >
            <span className={navLabel}>{node.name}</span>
            <Count>{tagPaperTotal(node)}</Count>
          </Link>
          {node.children.length > 0 && (
            <div className="ml-3 border-l border-foreground/15 pl-1">
              <TagItems nodes={node.children} activePath={activePath} />
            </div>
          )}
        </div>
      ))}
    </>
  );
}

/* ----------------------------- 侧栏 ----------------------------- */

function Sidebar({
  collections,
  views,
  projects,
  workspaces,
  tags,
  stats,
}: Omit<LibraryShellProps, "meta" | "backendError" | "children" | "stats"> & {
  stats: LibraryStats | null;
}) {
  const t = useTranslations("library");
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const activeView = searchParams.get("view");
  const activeProject = searchParams.get("project");
  const activeTag = searchParams.get("tag");
  const activeCollection = searchParams.get("collection");
  const activeStatus = searchParams.get("status");
  const unfiled = searchParams.get("unfiled") === "1";
  const starred = searchParams.get("starred") === "1";
  const withStaged = searchParams.get("staged") === "1";
  const onList = pathname === "/library";
  const onAll = onList && !searchParams.toString();
  const [collapsedCollections, setCollapsedCollections] = useState<Set<string>>(() => new Set());
  const toggleCollection = (id: string) => {
    setCollapsedCollections((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const statusCount = (status: string) => stats?.byStatus?.[status as ReadingStatus] ?? 0;
  const onOverview = pathname === "/library/overview";

  return (
    <nav className="flex flex-col gap-5 px-1 py-1 text-sm">
      {/* 总览：把「库里有什么」做成图表单独一页（页头不再堆概览条） */}
      <div className="space-y-0.5">
        <Link
          href="/library/overview"
          aria-current={onOverview ? "page" : undefined}
          className={cn(navItem, onOverview && navItemActive)}
        >
          <ChartColumn className="size-4 shrink-0 opacity-70" /> {t("overviewTitle")}
        </Link>
      </div>

      {/* 书架：按阅读状态切片是研究者最常用的入口，计数来自 /library/stats */}
      <section>
        <SectionLabel>{t("shelf")}</SectionLabel>
        <div className="space-y-0.5">
          <Link href="/library" aria-current={onAll ? "page" : undefined} className={cn(navItem, onAll && navItemActive)}>
            <Layers className="size-4 shrink-0 opacity-70" /> {t("allPapers")}
            <Count>{stats?.papers}</Count>
          </Link>
          {READING_STATUSES.map((status) => (
            <Link
              key={status}
              href={`/library?status=${status}`}
              aria-current={onList && activeStatus === status ? "page" : undefined}
              className={cn(navItem, onList && activeStatus === status && navItemActive)}
            >
              <StatusDot status={status} className="size-1.5" />
              {t(`status_${status}`)}
              <Count>{statusCount(status)}</Count>
            </Link>
          ))}
          <Link
            href="/library?starred=1"
            aria-current={starred ? "page" : undefined}
            className={cn(navItem, starred && navItemActive)}
          >
            <Star className="size-4 shrink-0 opacity-70" /> {t("starred")}
          </Link>
          <Link
            href="/library?unfiled=1"
            aria-current={unfiled ? "page" : undefined}
            className={cn(navItem, unfiled && navItemActive)}
          >
            <FolderOpen className="size-4 shrink-0 opacity-70" /> {t("unfiled")}
          </Link>
          <Link
            href="/library?staged=1"
            aria-current={withStaged ? "page" : undefined}
            className={cn(navItem, withStaged && navItemActive)}
          >
            <FlaskConical className="size-4 shrink-0 opacity-70" /> {t("withStaged")}
            <Count>{stats?.staged}</Count>
          </Link>
          <Link
            href="/library/trash"
            aria-current={pathname === "/library/trash" ? "page" : undefined}
            className={cn(navItem, pathname === "/library/trash" && navItemActive)}
          >
            <Trash2 className="size-4 shrink-0 opacity-70" /> {t("trash")}
          </Link>
        </div>
      </section>

      <section>
        <SectionLabel action={<ManageLink href="/library/collections" label={t("manageCollections")} />}>
          {t("collections")}
        </SectionLabel>
        {collections.length === 0 ? (
          <p className="px-2.5 text-xs text-muted-foreground/70">{t("noCollections")}</p>
        ) : (
          <CollectionItems
            nodes={collections}
            activeId={activeCollection}
            collapsedIds={collapsedCollections}
            onToggle={toggleCollection}
          />
        )}
      </section>

      <section>
        <SectionLabel action={<ManageButton kind="projects" label={t("manageProjects")} />}>
          {t("projects")}
        </SectionLabel>
        {projects.length === 0 ? (
          <p className="px-2.5 text-xs text-muted-foreground/70">{t("noProjects")}</p>
        ) : (
          projects.map((project) => (
            <Link
              key={project.id}
              href={`/library?project=${project.id}`}
              aria-current={activeProject === project.id ? "page" : undefined}
              title={project.name}
              className={cn(navItemWrap, activeProject === project.id && navItemActive)}
            >
              <span className={navLabel}>{project.name}</span>
              <Count>{project.paperCount}</Count>
            </Link>
          ))
        )}
      </section>

      <section>
        <SectionLabel action={<ManageButton kind="workspaces" label={t("manageWorkspaces")} />}>
          {t("researchWorkspaces")}
        </SectionLabel>
        {workspaces.length === 0 ? (
          <p className="px-2.5 text-xs text-muted-foreground/70">{t("noWorkspaces")}</p>
        ) : (
          workspaces.map((workspace) => (
            <Link
              key={workspace.id}
              href={`/library/workspaces/${workspace.id}`}
              aria-current={pathname === `/library/workspaces/${workspace.id}` ? "page" : undefined}
              title={workspace.name}
              className={cn(
                navItemWrap,
                pathname === `/library/workspaces/${workspace.id}` && navItemActive,
              )}
            >
              <FlaskConical className="mt-0.5 size-4 shrink-0 opacity-70" />
              <span className={navLabel}>{workspace.name}</span>
              <Count>{workspace.pendingCount}</Count>
            </Link>
          ))
        )}
      </section>

      {views.length > 0 && (
        <section>
          <SectionLabel action={<ManageButton kind="views" label={t("manageViews")} />}>
            {t("views")}
          </SectionLabel>
          {views.map((view) => (
            <Link
              key={view.id}
              href={`/library?view=${view.id}`}
              aria-current={activeView === view.id ? "page" : undefined}
              title={view.name}
              className={cn(navItemWrap, activeView === view.id && navItemActive)}
            >
              <span className={navLabel}>{view.name}</span>
              <Count>{view.count}</Count>
            </Link>
          ))}
        </section>
      )}

      <section>
        <SectionLabel>{t("tags")}</SectionLabel>
        {tags.length === 0 ? (
          <p className="px-2.5 text-xs text-muted-foreground/70">{t("noTags")}</p>
        ) : (
          <TagItems nodes={tags} activePath={activeTag} />
        )}
      </section>
    </nav>
  );
}

/* ----------------------------- 外壳 ----------------------------- */

export function LibraryShell({
  collections,
  views,
  projects,
  workspaces,
  tags,
  meta,
  stats,
  backendError,
  children,
}: LibraryShellProps) {
  const t = useTranslations("library");
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const onSettings = pathname === "/library/settings";
  // PDF / 网页快照阅读器要吃满视口：外壳的页头、概览条、侧栏全部让开，
  // 只留一个返回链接（阅读器自带）。
  const onReader = /^\/library\/papers\/[^/]+\/read$/.test(pathname);
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { staleTime: 15_000, retry: 1 } },
      }),
  );
  const [mobileOpen, setMobileOpen] = useState(false);
  const [manage, setManage] = useState<ManageKind | null>(null);
  const openManage = (kind: ManageKind) => {
    // 移动端目录面板里的「+」：先收面板再开弹窗，免得弹窗关掉后还停在目录里
    setMobileOpen(false);
    setManage(kind);
  };

  // 移动端目录面板在选中集合/标签/视图/项目后应自动收起
  useEffect(() => {
    setMobileOpen(false);
  }, [pathname, searchParams]);

  if (onReader) {
    return (
      <QueryClientProvider client={queryClient}>
        <div className={cn(CONTAINER_WIDE, "pb-6 pt-4")}>
          <LibraryOrganizeProvider collections={collections} projects={projects} tags={tags}>
            {children}
          </LibraryOrganizeProvider>
        </div>
      </QueryClientProvider>
    );
  }

  const stagedTotal = stats?.staged ?? workspaces.reduce((sum, item) => sum + item.pendingCount, 0);

  return (
    <QueryClientProvider client={queryClient}>
      <LibraryManageProvider openManage={openManage}>
      {/* 列宽用文献库宽列（`lib/layout/container.ts` 的 CONTAINER_WIDE）：
          1152px 里再切 224px 侧栏后表格只剩 ~870px，标题普遍折三行；宽屏放开到
          1760px，窄屏自然等于视口宽度。顶栏在 /library 下用同一列宽，logo 与内容
          左缘对齐。内边距与站内其它页面一致（px-4 sm:px-6）。 */}
      <div className={cn(CONTAINER_WIDE, "pb-16 pt-8 sm:pt-10")}>
        <header className="mb-6 flex flex-col gap-4 border-b border-border/60 pb-6">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
            <h1 className="text-3xl font-bold" title={meta ? `paperdb ${meta.version}` : undefined}>
              {t("title")}
            </h1>
            <div className="flex items-center gap-1.5">
              {!backendError && (
                <button
                  type="button"
                  onClick={() => setMobileOpen(true)}
                  aria-label={t("browse")}
                  className={cn(buttonVariants({ variant: "outline", size: "sm" }), "xl:hidden")}
                >
                  <Menu data-icon="inline-start" />
                  {t("browse")}
                </button>
              )}
              <Link
                href="/library/settings"
                data-slot="button"
                aria-current={onSettings ? "page" : undefined}
                className={buttonVariants({
                  variant: onSettings ? "secondary" : "ghost",
                  size: "sm",
                  className: "text-muted-foreground",
                })}
              >
                <Settings2 data-icon="inline-start" /> {t("settings")}
              </Link>
              <Link
                href="/library/import"
                data-slot="button"
                className={buttonVariants({ variant: "brand", size: "sm" })}
              >
                <Upload data-icon="inline-start" /> {t("import")}
              </Link>
            </div>
          </div>

          {/* 页头只留一行规模说明（与站内其它页面的「标题 + 一行描述」同构）；
              详细分布放在 /library/overview 的图表里，不再在页头堆概览条。 */}
          {backendError ? (
            <p className="text-sm text-muted-foreground">{t("backendOffline")}</p>
          ) : (
            stats && (
              <p className="text-sm tabular-nums text-muted-foreground">
                {t("libraryMeta", { papers: stats.papers })}
                {stagedTotal > 0 && (
                  <>
                    <span aria-hidden className="mx-1.5 text-muted-foreground/35">
                      ·
                    </span>
                    <Link
                      href="/library?staged=1"
                      title={t("stagedHint")}
                      className="underline decoration-border underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground/40"
                    >
                      {t("stagedCount", { count: stagedTotal })}
                    </Link>
                  </>
                )}
                <span aria-hidden className="mx-1.5 text-muted-foreground/35">
                  ·
                </span>
                <Link
                  href="/library/overview"
                  className="underline decoration-border underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground/40"
                >
                  {t("overviewLink")}
                </Link>
              </p>
            )
          )}
        </header>

        <div className="flex flex-col gap-6 xl:flex-row xl:items-start">
          {/* 1024–1279 也收起侧栏：这段宽度下「侧栏 + 表格最小 720」会把标题列
              压到 ~320px，标题普遍折成三行；窄屏入口由页头的「目录」按钮提供。
              侧栏 224px（w-56）：名称条目允许折到两行（见 navItemWrap），
              滚动条用细条，避免在侧栏里占掉一条常驻的灰轨。 */}
          {!backendError && (
            <aside className="sticky top-20 hidden max-h-[calc(100svh-6rem)] w-56 shrink-0 overflow-y-auto [scrollbar-width:thin] xl:block">
              <Sidebar
                collections={collections}
                views={views}
                projects={projects}
                workspaces={workspaces}
                tags={tags}
                stats={stats}
              />
            </aside>
          )}

          {!backendError && (
            <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
              <SheetContent side="left" className="w-72 overflow-y-auto">
                <SheetTitle className="sr-only">{t("browse")}</SheetTitle>
                <Sidebar
                  collections={collections}
                  views={views}
                  projects={projects}
                  workspaces={workspaces}
                  tags={tags}
                  stats={stats}
                />
              </SheetContent>
            </Sheet>
          )}

          <div className="min-w-0 flex-1">
            <LibraryOrganizeProvider collections={collections} projects={projects} tags={tags}>
              {children}
            </LibraryOrganizeProvider>
          </div>
        </div>
      </div>

      {/* 管理弹窗与正文共用 organize context（项目弹窗要读集合树），所以放在 provider 之外、provider 之内 */}
      <LibraryOrganizeProvider collections={collections} projects={projects} tags={tags}>
        <ProjectsManageDialog
          open={manage === "projects"}
          onOpenChange={(open) => !open && setManage(null)}
          projects={projects}
        />
        <ViewsManageDialog
          open={manage === "views"}
          onOpenChange={(open) => !open && setManage(null)}
          views={views}
        />
        <WorkspacesManageDialog
          open={manage === "workspaces"}
          onOpenChange={(open) => !open && setManage(null)}
          workspaces={workspaces}
        />
      </LibraryOrganizeProvider>
      </LibraryManageProvider>
    </QueryClientProvider>
  );
}
