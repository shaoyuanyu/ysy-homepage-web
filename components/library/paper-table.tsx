"use client";

import { useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  FileText,
  FlaskConical,
  FolderCog,
  Globe,
  MessageSquareText,
  Star,
  Upload,
  X,
} from "lucide-react";

import { RowCheckbox } from "@/components/library/row-checkbox";
import { useLibraryOrganize } from "@/components/library/library-organize-context";
import { GradeBadges, LibraryEmpty } from "@/components/library/primitives";
import { ProgressLabel, StatusGlyph } from "@/components/library/reading-progress";
import { OrganizeDialog } from "@/components/library/organize-dialog";
import { OwnershipBadge } from "@/components/library/ownership-badge";
import { PaperMembershipLine } from "@/components/library/paper-membership-line";
import { buttonVariants } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import { flattenTagPaths } from "@/lib/library/tags";
import { authorLine, compactDate, venueShort } from "@/lib/library/format";
import { OWNERSHIP_FILTERS, READING_STATUSES } from "@/lib/library/constants";
import {
  buildCollectionSubtrees,
  collectPaperMemberships,
  flattenCollections,
} from "@/lib/library/projects";
import type { PaperSummary } from "@/lib/library/types";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ *
 * 行解剖
 *
 * 论文（标题 + 作者/标签 + 归属）｜发表（venue + 等级徽章）｜文件｜阅读｜添加
 *
 * - 标题 14px/medium、最多两行；作者最多 2 位 + et al.；`#topic` 最多 1 个 + `+N`
 *   （纯文本、悬停下划线，不是药丸）。
 * - 等级徽章改用全站 `lib/design/grade.ts`（与 /ccf · /venues 同一套），
 *   不再是文献库私房的「A 级用暖色」。
 * - 附件/批注是独立的「文件」列：「这篇能不能读、有没有笔记」。
 * - 「阅读」列 = 状态 + 进度一个单元（状态点外套进度弧 + `12/30 页`），见
 *   `reading-progress.tsx`；进度不再以 `p.N` 的形式挤在「文件」列里。
 * - 集合/项目归属降为安静的文字条目（图标 + 名称），归类按钮收进悬停操作，
 *   不再每行常驻一枚虚线按钮。
 * ------------------------------------------------------------------ */

export function PaperMeta({
  paper,
  showStaged = true,
  linkable = true,
  stacked = false,
}: {
  paper: PaperSummary;
  /** 工作区本身已经在「调研中」，行内不必再打一次标记 */
  showStaged?: boolean;
  /** 工作区里标签不做筛选入口，避免把用户带离当前工作区 */
  linkable?: boolean;
  /** 窄屏：作者独占一行，标签/附件换到下一行，作者才不会被标签挤断 */
  stacked?: boolean;
}) {
  const authors = authorLine(paper.authors, 2);
  if (stacked) {
    return (
      <div className="mt-1 min-w-0 text-xs text-muted-foreground">
        {authors && (
          <span className="block truncate" title={authorLine(paper.authors, 12)}>
            {authors}
          </span>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <OwnershipBadge ownership={paper.state.ownership} />
          <TopicTags tags={paper.tags} limit={2} linkable={linkable} wrap />
          {showStaged && paper.staged && <StagedMark />}
        </div>
      </div>
    );
  }
  return (
    // 行内第二行：20px 行盒（与标题行、venue 行同一套行距），归属徽章压到 h-5，
    // 否则它 22px 的高度会把这一行顶高 2px、整行基线跟着错位。
    <div className="flex min-h-5 min-w-0 items-center gap-x-2.5 text-xs leading-5 text-muted-foreground">
      <OwnershipBadge ownership={paper.state.ownership} className="h-5 py-0" />
      {authors && (
        <span className="min-w-0 flex-1 truncate" title={authorLine(paper.authors, 12)}>
          {authors}
        </span>
      )}
      <TopicTags tags={paper.tags} limit={1} linkable={linkable} />
      {showStaged && paper.staged && <StagedMark />}
    </div>
  );
}

/** 调研工作区里的论文：列表显式说明它们尚未入库。 */
function StagedMark() {
  const t = useTranslations("library");
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-xs leading-5 text-muted-foreground/75"
      title={t("stagedHint")}
    >
      <FlaskConical className="size-3 text-muted-foreground/55" />
      {t("staged")}
    </span>
  );
}

/** 主题标签：`status/*` 已由「状态」列表达；只显示末段，整串放 title。 */
function TopicTags({
  tags,
  limit,
  className,
  linkable = false,
  wrap = false,
}: {
  tags: string[];
  limit: number;
  className?: string;
  linkable?: boolean;
  wrap?: boolean;
}) {
  const topics = tags.filter((path) => !path.startsWith("status/"));
  if (topics.length === 0) return null;
  const shown = topics.slice(0, limit);
  const rest = topics.length - shown.length;
  return (
    <span
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-1.5",
        wrap && "flex-wrap gap-y-1",
        className,
      )}
    >
      {shown.map((path) => {
        const label = `#${path.split("/").pop()}`;
        const className2 = cn(
          "truncate text-xs leading-5 text-muted-foreground transition-colors hover:text-foreground hover:underline hover:underline-offset-2",
          wrap ? "max-w-full" : "max-w-40",
        );
        return linkable ? (
          <Link
            key={path}
            href={`/library?tag=${encodeURIComponent(path)}`}
            title={path}
            className={className2}
          >
            {label}
          </Link>
        ) : (
          <span key={path} title={path} className={className2}>
            {label}
          </span>
        );
      })}
      {rest > 0 && (
        <span className="shrink-0 text-xs leading-5 text-muted-foreground/70" title={topics.join(", ")}>
          +{rest}
        </span>
      )}
    </span>
  );
}

/** 星标快捷开关：悬停整行或已星标时出现；移动端整卡是 <a>，不能用按钮。 */
function StarToggle({
  paper,
  alwaysVisible = false,
  className,
}: {
  paper: PaperSummary;
  alwaysVisible?: boolean;
  className?: string;
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  const toggle = async () => {
    setBusy(true);
    try {
      await libraryApi(`/papers/${paper.id}/state`, {
        method: "PATCH",
        body: JSON.stringify({ starred: !paper.state.starred }),
      });
      router.refresh();
    } catch (caught) {
      // 失败必须让用户知道：静默失败会让人以为星标已经加上
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      disabled={busy}
      aria-pressed={paper.state.starred}
      aria-label={t("starred")}
      title={t("starred")}
      onClick={(event) => {
        event.stopPropagation();
        void toggle();
      }}
      className={cn(
        "shrink-0 rounded-md p-1 transition-all focus-visible:ring-2 focus-visible:ring-ring/40",
        className,
        paper.state.starred
          ? "text-amber-500 hover:bg-amber-500/10"
          : alwaysVisible
            ? "text-muted-foreground/40 hover:bg-accent hover:text-amber-500"
            : "text-muted-foreground/30 opacity-0 hover:bg-accent hover:text-amber-500 focus-visible:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100",
      )}
    >
      <Star className={cn("size-3.5", paper.state.starred && "fill-amber-400")} />
    </button>
  );
}

/** 状态可直接改（书架场景最高频的操作）；失败回滚并 toast。 */
function StatusSelect({
  paper,
  align = "start",
}: {
  paper: PaperSummary;
  align?: "start" | "end";
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const [status, setStatus] = useState(paper.state.status);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setStatus(paper.state.status);
  }, [paper.state.status]);

  const change = async (next: string) => {
    const previous = status;
    setStatus(next as PaperSummary["state"]["status"]);
    setBusy(true);
    try {
      await libraryApi(`/papers/${paper.id}/state`, {
        method: "PATCH",
        body: JSON.stringify({ status: next }),
      });
      router.refresh();
    } catch (caught) {
      setStatus(previous);
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(false);
    }
  };

  const items = READING_STATUSES.map((item) => ({
    value: item,
    label: t(`status_${item}`),
  }));

  return (
    <Select
      items={items}
      value={status}
      onValueChange={(next) => {
        if (next) void change(next);
      }}
    >
      <SelectTrigger
        disabled={busy}
        aria-label={`${t("status")}: ${paper.title}`}
        title={t("status")}
        className={cn(
          // h-5：状态文字与标题行同心（原 h-7 的文字中心低 4px，整行看起来参差）；
          // 点击热区用 after 上下各扩 4px，不占布局高度。
          "relative -ml-1 h-5 w-fit gap-0 rounded-md border-0 bg-transparent py-0 pl-6 pr-0.5 text-xs leading-5 shadow-none after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 data-[size=default]:h-5 dark:bg-transparent dark:hover:bg-accent [&_svg]:!size-3",
          status === "unread"
            ? "text-muted-foreground hover:text-foreground"
            : "text-foreground/80 hover:text-foreground",
        )}
      >
        {/* 状态点 + 进度弧（16px 占位固定：能画出比例才画环，文字仍然左对齐） */}
        <StatusGlyph
          status={status}
          page={paper.state.progressPage}
          total={paper.counts.pageCount}
          className="pointer-events-none absolute left-0.5"
        />
        <SelectValue />
      </SelectTrigger>
      {/* 行内状态触发器就在表格最右缘：让弹层在触发器下方展开并靠右对齐 */}
      <SelectContent align={align} alignItemWithTrigger={false} className="min-w-36">
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} label={item.label}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** 发表列：会议/期刊名 + 等级徽章（等级只作为论文的注脚出现）。 */
export function VenueCell({ paper, compact = false }: { paper: PaperSummary; compact?: boolean }) {
  const t = useTranslations("library");
  const venue =
    venueShort(paper.venue, paper.year) ??
    `${t(`kind_${paper.kind}`)} '${String(paper.year).slice(-2)}`;
  const venueTitle = paper.venue?.fullName;
  const badges = <GradeBadges paper={paper} />;

  if (compact) {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span
          className="inline-block max-w-full truncate align-bottom text-foreground/75"
          title={venueTitle ?? venue}
        >
          {venue}
        </span>
        {badges}
      </div>
    );
  }

  return (
    // 每行 20px 行盒：venue 折到第二行时仍与左列的作者行、状态列的进度行同基线
    <div className="min-w-0">
      <div className="line-clamp-2 text-xs leading-5 text-foreground/75" title={venueTitle ?? venue}>
        {venue}
      </div>
      {badges && <div className="flex h-5 items-center">{badges}</div>}
    </div>
  );
}

/** 附件列：PDF / 网页快照 / 批注——「能不能读、有没有笔记」。
 *  阅读进度不在这里：它和状态合成一个单元放在「阅读」列（见 reading-progress.tsx）。 */
export function Attachments({ paper }: { paper: PaperSummary }) {
  const t = useTranslations("library");
  const { pdfFiles, webSnapshots, annotations } = paper.counts;
  if (pdfFiles === 0 && webSnapshots === 0 && annotations === 0) {
    return <span className="flex h-5 w-fit items-center text-xs text-muted-foreground/40">—</span>;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 text-xs tabular-nums text-muted-foreground">
      {pdfFiles > 0 && (
        <span className="inline-flex h-5 items-center gap-1" title={t("files")}>
          <FileText className="size-3.5" /> {pdfFiles}
        </span>
      )}
      {webSnapshots > 0 && (
        <span className="inline-flex h-5 items-center gap-1" title={t("webSnapshots")}>
          <Globe className="size-3.5" /> {webSnapshots}
        </span>
      )}
      {annotations > 0 && (
        <span className="inline-flex h-5 items-center gap-1" title={t("annotations")}>
          <MessageSquareText className="size-3.5" /> {annotations}
        </span>
      )}
    </div>
  );
}

/** 列表里的评分：静态五颗星。没人评分时整列收起（见 PaperTable）。 */
function RatingCell({ rating }: { rating: number | null }) {
  const t = useTranslations("library");
  if (!rating) {
    return (
      <span className="flex h-5 w-fit items-center text-xs text-muted-foreground/40" title={t("noRating")}>
        —
      </span>
    );
  }
  return (
    <span
      className="inline-flex h-5 items-center gap-0.5"
      role="img"
      aria-label={`${t("rating")} ${rating}/5`}
      title={`${t("rating")} ${rating}/5`}
    >
      {[1, 2, 3, 4, 5].map((value) => (
        <Star
          key={value}
          className={cn(
            "size-3",
            value <= rating ? "fill-amber-400 text-amber-500" : "text-muted-foreground/20",
          )}
        />
      ))}
    </span>
  );
}

export function PaperTable({
  items,
  filtered = false,
  layout = "table",
}: {
  items: PaperSummary[];
  filtered?: boolean;
  /** 桌面端布局：表格（默认）或卡片；窄屏始终是卡片 */
  layout?: "table" | "cards";
}) {
  const router = useRouter();
  const t = useTranslations("library");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [tag, setTag] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [organizePapers, setOrganizePapers] = useState<PaperSummary[] | null>(null);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const returnTo = `${pathname}${searchParams.size ? `?${searchParams.toString()}` : ""}`;
  const detailHref = (paperId: string) =>
    `/library/papers/${paperId}?from=${encodeURIComponent(returnTo)}`;
  const { collections, projects, tags } = useLibraryOrganize();
  const tagPaths = useMemo(() => flattenTagPaths(tags), [tags]);
  const collectionSubtrees = useMemo(() => buildCollectionSubtrees(collections), [collections]);
  const collectionNames = useMemo(
    () => new Map(flattenCollections(collections).map((option) => [option.id, option.name])),
    [collections],
  );
  const memberships = useMemo(
    () =>
      new Map(
        items.map((paper) => [
          paper.id,
          collectPaperMemberships(paper, collectionNames, projects, collectionSubtrees),
        ]),
      ),
    [items, collectionNames, projects, collectionSubtrees],
  );
  const allSelected = items.length > 0 && selected.size === items.length;
  const allStarred =
    selected.size > 0 &&
    items.filter((item) => selected.has(item.id)).every((item) => item.state.starred);

  const selectedTagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const paper of items) {
      if (!selected.has(paper.id)) continue;
      for (const path of paper.tags) counts.set(path, (counts.get(path) ?? 0) + 1);
    }
    return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [items, selected]);

  const selectedIds = useMemo(() => [...selected], [selected]);
  // 没人评分时整列收起：整列「—」不提供任何信息，还会吃掉标题宽度
  const showRating = items.some((paper) => paper.state.rating);

  // 筛选/翻页/刷新后列表变了：清掉跨列表的选中项
  useEffect(() => {
    setSelected(new Set());
  }, [items]);

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const bulk = async (patch: Record<string, unknown>) => {
    if (!selectedIds.length) return;
    setBusy(true);
    setError(null);
    try {
      await libraryApi("/papers/bulk", {
        method: "PATCH",
        body: JSON.stringify({ ids: selectedIds, patch }),
      });
      setSelected(new Set());
      setTag("");
      router.refresh();
    } catch (caught) {
      setError(errorText(caught, t));
    } finally {
      setBusy(false);
    }
  };

  if (items.length === 0) {
    return (
      <LibraryEmpty
        icon={<FileText />}
        title={filtered ? t("noResults") : t("emptyTitle")}
        description={filtered ? t("noResultsHint") : t("emptyBody")}
        action={
          filtered ? (
            <Link
              href="/library"
              data-slot="button"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <X data-icon="inline-start" /> {t("clearFilters")}
            </Link>
          ) : (
            <Link
              href="/library/import"
              data-slot="button"
              className={buttonVariants({ size: "sm" })}
            >
              <Upload data-icon="inline-start" /> {t("import")}
            </Link>
          )
        }
        className="border-0"
      />
    );
  }

  const bulkButton = cn(
    buttonVariants({ variant: "outline", size: "sm" }),
    "font-normal text-muted-foreground",
  );

  return (
    <div>
      {/* 批量操作条：粘在顶栏下方。放在列表上方——若放在表格末尾，用户选中第一行后
          要滚到 1700px 之外才能操作。 */}
      {selected.size > 0 && (
        <div className="sticky top-16 z-20 flex flex-wrap items-center gap-2 border-b bg-muted/85 px-3 py-2 backdrop-blur sm:px-4">
          <span className="inline-flex items-center gap-2 text-xs font-medium tabular-nums">
            {t("selected", { count: selected.size })}
            <button
              type="button"
              onClick={() => setSelected(new Set())}
              aria-label={t("clearSelection")}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </span>
          <span aria-hidden className="hidden h-4 w-px bg-border sm:block" />
          <Select
            items={READING_STATUSES.map((item) => ({ value: item, label: t(`status_${item}`) }))}
            value={null}
            onValueChange={(next) => {
              if (next) void bulk({ state: { status: next } });
            }}
          >
            <SelectTrigger
              aria-label={t("bulkStatus")}
              className="h-7 w-fit gap-1 rounded-md border border-border bg-background px-2 py-0 text-xs shadow-none hover:bg-accent data-[size=default]:h-7 dark:bg-background dark:hover:bg-accent [&_svg]:!size-3.5"
            >
              <SelectValue placeholder={t("bulkStatus")} />
            </SelectTrigger>
            <SelectContent align="start">
              {READING_STATUSES.map((status) => (
                <SelectItem key={status} value={status} label={t(`status_${status}`)}>
                  {t(`status_${status}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            items={OWNERSHIP_FILTERS.map((value) => ({ value, label: t(`ownership_${value}`) }))}
            value={null}
            onValueChange={(next) => {
              if (next) void bulk({ state: { ownership: next } });
            }}
          >
            <SelectTrigger
              aria-label={t("ownership")}
              className="h-7 w-fit gap-1 rounded-md border border-border bg-background px-2 py-0 text-xs shadow-none hover:bg-accent data-[size=default]:h-7 dark:bg-background dark:hover:bg-accent [&_svg]:!size-3.5"
            >
              <SelectValue placeholder={t("ownership")} />
            </SelectTrigger>
            <SelectContent align="start">
              {OWNERSHIP_FILTERS.map((value) => (
                <SelectItem key={value} value={value} label={t(`ownership_${value}`)}>
                  {t(`ownership_${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <button
            type="button"
            data-slot="button"
            disabled={busy}
            aria-pressed={allStarred}
            onClick={() => void bulk({ state: { starred: !allStarred } })}
            className={bulkButton}
          >
            <Star className={cn("size-3.5", allStarred && "fill-amber-400 text-amber-500")} />
            {t("starred")}
          </button>
          <button
            type="button"
            data-slot="button"
            disabled={busy}
            onClick={() => setOrganizePapers(items.filter((paper) => selected.has(paper.id)))}
            className={bulkButton}
          >
            <FolderCog className="size-3.5" /> {t("organize")}
          </button>
          <div className="flex min-w-0 items-center gap-1">
            <datalist id="library-tag-options">
              {tagPaths.map((path) => (
                <option key={path} value={path} />
              ))}
            </datalist>
            <input
              value={tag}
              onChange={(event) => setTag(event.target.value)}
              placeholder={t("bulkTagPlaceholder")}
              list="library-tag-options"
              aria-label={t("bulkTagPlaceholder")}
              className="h-7 w-32 rounded-md border border-border bg-background px-2 text-xs outline-none transition-colors placeholder:text-muted-foreground/60 focus-visible:ring-2 focus-visible:ring-ring/40 sm:w-40"
            />
            <button
              type="button"
              data-slot="button"
              disabled={!tag.trim() || busy}
              onClick={() => void bulk({ addTags: [tag.trim()] })}
              className={bulkButton}
            >
              {t("bulkAddTag")}
            </button>
          </div>
          <Popover>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-slot="button"
                  disabled={busy || selectedTagCounts.length === 0}
                  className={bulkButton}
                />
              }
            >
              {t("bulkRemoveTag")}
            </PopoverTrigger>
            <PopoverContent align="start" className="max-h-64 w-60 overflow-y-auto p-1">
              <div className="space-y-0.5">
                {selectedTagCounts.map(([path, count]) => (
                  <button
                    key={path}
                    type="button"
                    onClick={() => void bulk({ removeTags: [path] })}
                    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs transition-colors hover:bg-accent"
                  >
                    <span className="min-w-0 flex-1 truncate" title={path}>
                      {path.split("/").join(" › ")}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">{count}</span>
                  </button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
          {busy && <span className="text-xs text-muted-foreground">…</span>}
          {error && (
            <span role="alert" className="basis-full text-xs text-destructive">
              {error}
            </span>
          )}
        </div>
      )}

      {/* ---- 桌面：表格 ---- */}
      <div className={cn("overflow-x-auto", layout === "cards" ? "hidden" : "hidden md:block")}>
        <table className="w-full min-w-[640px] table-fixed border-collapse text-sm">
          <thead className="border-b text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-4 py-2.5 font-medium whitespace-nowrap">
                <div className="flex items-center gap-2">
                  <RowCheckbox
                    checked={allSelected}
                    onChange={() =>
                      setSelected(allSelected ? new Set() : new Set(items.map((item) => item.id)))
                    }
                    label={t("selectAllPage")}
                    className="-ml-1"
                  />
                  <span>{t("paper")}</span>
                </div>
              </th>
              <th className="w-[150px] px-3 py-2.5 font-medium whitespace-nowrap">
                {t("venueColumn")}
              </th>
              <th className="w-[88px] px-3 py-2.5 font-medium whitespace-nowrap">{t("files")}</th>
              {/* 112px：状态环 16px + 「已略读」36px + 下拉箭头 12px ≈ 70px；进度行
                  「12/30 页」在 12px tabular-nums 下 ≈ 52px（左对齐状态文字，pl-5）。 */}
              <th className="w-[112px] px-2 py-2.5 font-medium whitespace-nowrap">
                {t("readingColumn")}
              </th>
              {showRating && (
                <th className="hidden w-[84px] px-2 py-2.5 font-medium whitespace-nowrap lg:table-cell">
                  {t("rating")}
                </th>
              )}
              {/* 108px：`2026-12-05` 在 12px tabular-nums 下实测 77.8px，加两侧 px-3（24px）
                  需要 ≥102px；92px 时日期会越过单元格右内边距 9.8px、被卡片右缘裁掉
                  （2026-12-06 用户报「最右边一栏添加显示不全」）。 */}
              <th className="hidden w-[108px] px-3 py-2.5 font-medium whitespace-nowrap xl:table-cell">
                {t("addedColumn")}
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((paper) => (
              <tr
                key={paper.id}
                onClick={(event) => {
                  // 整行可点（标题仍是真链接，可右键/新标签打开）；排除行内控件
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  if ((event.target as HTMLElement).closest("a,button,input,select,label")) return;
                  // 拖选标题文字准备复制时不要跳转
                  if (window.getSelection()?.toString()) return;
                  router.push(detailHref(paper.id));
                }}
                className={cn(
                  "group/row cursor-pointer border-b border-border/70 align-top transition-colors last:border-b-0 hover:bg-accent/50",
                  selected.has(paper.id) && "bg-accent/60",
                )}
              >
                <td className="px-4 py-3">
                  <div className="flex min-w-0 items-start gap-2">
                    <RowCheckbox
                      checked={selected.has(paper.id)}
                      onChange={() => toggle(paper.id)}
                      label={`${t("select")} ${paper.title}`}
                      className="-ml-1 mt-0.5 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-start gap-1">
                        <Link
                          href={detailHref(paper.id)}
                          title={paper.title}
                          className="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-5 transition-colors hover:text-foreground hover:underline hover:underline-offset-2"
                        >
                          {paper.title}
                        </Link>
                        {/* 行内操作：悬停才出现，不占常态视觉重量 */}
                        <span className="flex shrink-0 items-center">
                          <StarToggle paper={paper} className="-my-px" />
                          <button
                            type="button"
                            aria-label={t("organize")}
                            title={t("organize")}
                            onClick={(event) => {
                              event.stopPropagation();
                              setOrganizePapers([paper]);
                            }}
                            className="-my-px rounded-md p-1 text-muted-foreground/30 opacity-0 transition-all hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
                          >
                            <FolderCog className="size-3.5" />
                          </button>
                        </span>
                      </div>
                      <PaperMeta paper={paper} />
                      <PaperMembershipLine memberships={memberships.get(paper.id) ?? []} />
                    </div>
                  </div>
                </td>
                <td className="px-3 py-3">
                  <VenueCell paper={paper} />
                </td>
                <td className="px-3 py-3">
                  <Attachments paper={paper} />
                </td>
                <td className="px-2 py-3">
                  {/* 状态 + 进度合成一格：状态可改，进度在它下面一行（pl-4 与状态文字左对齐） */}
                  <div className="flex flex-col items-start">
                    <StatusSelect paper={paper} align="end" />
                    <ProgressLabel
                      page={paper.state.progressPage}
                      total={paper.counts.pageCount}
                      className="pl-5"
                    />
                  </div>
                </td>
                {showRating && (
                  <td className="hidden px-2 py-3 lg:table-cell">
                    <RatingCell rating={paper.state.rating} />
                  </td>
                )}
                <td className="hidden px-3 py-3 xl:table-cell">
                  <span className="flex h-5 w-fit items-center whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                    {compactDate(paper.createdAt)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ---- 卡片：窄屏始终用；桌面在「卡片」布局下也用 ---- */}
      <ul
        className={cn(
          "divide-y",
          layout === "cards"
            ? "md:grid md:grid-cols-2 md:divide-y-0 xl:grid-cols-3"
            : "md:hidden",
        )}
      >
        {items.map((paper) => (
          <li
            key={paper.id}
            className={cn(
              "flex gap-3 bg-card p-4 transition-colors active:bg-accent/50",
              layout === "cards" && "md:border-b md:border-border/70",
              selected.has(paper.id) && "bg-accent/60",
            )}
          >
            <RowCheckbox
              checked={selected.has(paper.id)}
              onChange={() => toggle(paper.id)}
              label={`${t("select")} ${paper.title}`}
              className="-ml-1 mt-1 shrink-0 self-start"
            />
            <div className="min-w-0 flex-1">
              {/* 只有标题是链接；状态/星标/标签放在链接外，手机上也能直接操作 */}
              <Link href={detailHref(paper.id)} className="block">
                <span className="block text-sm font-medium leading-[1.45]">{paper.title}</span>
              </Link>
              <div className="mt-1.5">
                <VenueCell paper={paper} compact />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <StatusSelect paper={paper} />
                <ProgressLabel
                  page={paper.state.progressPage}
                  total={paper.counts.pageCount}
                />
                <Attachments paper={paper} />
                <span className="text-xs tabular-nums text-muted-foreground/60">
                  {compactDate(paper.createdAt)}
                </span>
                {paper.state.starred && (
                  <StarToggle paper={paper} alwaysVisible className="ml-auto" />
                )}
              </div>
              <PaperMeta paper={paper} stacked showStaged />
              <PaperMembershipLine
                memberships={memberships.get(paper.id) ?? []}
                onOrganize={() => setOrganizePapers([paper])}
              />
            </div>
          </li>
        ))}
      </ul>

      <OrganizeDialog
        open={organizePapers !== null}
        onOpenChange={(open) => {
          if (!open) setOrganizePapers(null);
        }}
        papers={organizePapers ?? []}
        collections={collections}
        projects={projects}
      />
    </div>
  );
}
