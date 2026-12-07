"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  BookOpen,
  Download,
  FolderCog,
  GitMerge,
  Loader2,
  MoreHorizontal,
  Pencil,
  Star,
  Trash2,
  Upload,
} from "lucide-react";

import { CopyBibtexButton } from "@/components/library/copy-bibtex";
import { DeletePaperDialog } from "@/components/library/delete-paper-button";
import { useLibraryOrganize } from "@/components/library/library-organize-context";
import { OrganizeDialog } from "@/components/library/organize-dialog";
import { PaperDuplicatesDialog } from "@/components/library/paper-duplicates-dialog";
import { PaperMetadataDialog } from "@/components/library/paper-metadata-dialog";
import { LibraryPanel } from "@/components/library/primitives";
import { ProgressLabel, StatusGlyph } from "@/components/library/reading-progress";
import { buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi, patchJson, uploadPdf, waitForJob } from "@/lib/library/client";
import { OWNERSHIP_FILTERS, READING_STATUSES } from "@/lib/library/constants";
import { errorText } from "@/lib/library/errors";
import { flattenTagPaths } from "@/lib/library/tags";
import type {
  CollectionNode,
  PaperDetail,
  PaperOwnership,
  Project,
  ReadingStatus,
} from "@/lib/library/types";
import { cn } from "@/lib/utils";
import { isImeComposing } from "@/lib/utils/ime";

/** 属性选择器（归属/状态/评分）用无边框的 muted chip 风格：与列表筛选栏一致，
 *  文本框（标签路径）保留 2px 描边——「选择」和「输入」用两种视觉语言区分。
 *  弹层用 shadcn Select（Base UI），不再用系统原生下拉。
 *  整条操作条统一 h-8：选择器 / 星标 / 按钮 / 输入框不能出现三种高度。 */
const controlClass =
  "h-8 max-w-full rounded-lg border-0 bg-muted/60 py-0 pl-2.5 pr-1 text-sm text-muted-foreground shadow-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/40 dark:hover:bg-input/50 [&_svg]:!size-3.5";
/** 状态选择器要在文字左边放「状态点 + 进度弧」（同列表行，16px），左边距多留一格。 */
const statusControlClass = cn(controlClass, "relative pl-7");

/* ------------------------------------------------------------------ *
 * 页头操作：阅读（唯一黑色主操作）+ BibTeX + 「⋯」溢出菜单
 *
 * 编辑元数据 / 查重合并 / 删除都是低频且破坏性递增的操作：三个常驻图标按钮
 * 会把页头挤成工具栏，删除还多一次误触机会。收进一个菜单后，页头只剩
 * 「读这篇」和「引用它」两件事。
 * ------------------------------------------------------------------ */
export function PaperHeaderActions({
  paper,
  hasFile,
}: {
  paper: PaperDetail;
  hasFile: boolean;
}) {
  const t = useTranslations("library");
  const [metadataOpen, setMetadataOpen] = useState(false);
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {hasFile && (
        <Link
          href={`/library/papers/${paper.id}/read`}
          data-slot="button"
          className={buttonVariants({ size: "default" })}
        >
          <BookOpen data-icon="inline-start" /> {t("read")}
        </Link>
      )}
      <CopyBibtexButton paperId={paper.id} />
      <a
        href={`/api/library/papers/${paper.id}/bibtex`}
        data-slot="button"
        className={buttonVariants({ variant: "outline", size: "xs" })}
      >
        <Download data-icon="inline-start" /> {t("downloadBibtex")}
      </a>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              data-slot="button"
              aria-label={t("moreActions")}
              title={t("moreActions")}
              aria-haspopup="menu"
              className={buttonVariants({ variant: "outline", size: "icon" })}
            >
              <MoreHorizontal />
            </button>
          }
        />
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onClick={() => setMetadataOpen(true)}>
            <Pencil aria-hidden /> {t("editMetadata")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setDuplicatesOpen(true)}>
            <GitMerge aria-hidden /> {t("findDuplicates")}
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onClick={() => setDeleteOpen(true)}>
            <Trash2 aria-hidden /> {t("delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <PaperMetadataDialog paper={paper} open={metadataOpen} onOpenChange={setMetadataOpen} />
      <PaperDuplicatesDialog
        paperId={paper.id}
        paperTitle={paper.title}
        open={duplicatesOpen}
        onOpenChange={setDuplicatesOpen}
      />
      <DeletePaperDialog
        paperId={paper.id}
        title={paper.title}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 操作条：归属 | 状态 评分 星标 ‖ 归类 标签 上传 PDF
 *
 * 每个变更都是「乐观更新 → PATCH → 失败回滚 + toast」：详情页是研究者对着
 * 一篇论文反复改状态的地方，静默失败会让人以为标记已经生效。
 * ------------------------------------------------------------------ */
export function PaperActions({
  paper,
  collections,
  projects,
  hasFile,
}: {
  paper: PaperDetail;
  collections: CollectionNode[];
  projects: Project[];
  hasFile: boolean;
}) {
  const t = useTranslations("library");
  const { tags } = useLibraryOrganize();
  const tagPaths = useMemo(() => flattenTagPaths(tags), [tags]);
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [tag, setTag] = useState("");
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const [status, setStatus] = useState<ReadingStatus>(paper.state.status);
  const [rating, setRating] = useState<number | null>(paper.state.rating);
  const [ownership, setOwnership] = useState<PaperOwnership | null>(paper.state.ownership);
  const [starred, setStarred] = useState(paper.state.starred);

  useEffect(() => {
    setStatus(paper.state.status);
    setRating(paper.state.rating);
    setOwnership(paper.state.ownership);
    setStarred(paper.state.starred);
  }, [paper.state.status, paper.state.rating, paper.state.ownership, paper.state.starred]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await work();
      router.refresh();
      return true;
    } catch (caught) {
      toast.add({ title: errorText(caught, t), type: "error" });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const updateState = (patch: Record<string, unknown>) =>
    run(async () => {
      await patchJson(`/papers/${paper.id}/state`, patch);
    });

  const changeStatus = async (next: string) => {
    const previous = status;
    setStatus(next as ReadingStatus);
    if (!(await updateState({ status: next }))) setStatus(previous);
  };

  const changeRating = async (next: number | null) => {
    const previous = rating;
    setRating(next);
    if (!(await updateState({ rating: next }))) setRating(previous);
  };

  const changeOwnership = async (next: string) => {
    const previous = ownership;
    setOwnership(next === "none" ? null : (next as PaperOwnership));
    if (!(await updateState({ ownership: next }))) setOwnership(previous);
  };

  const toggleStar = async () => {
    const previous = starred;
    setStarred(!previous);
    if (!(await updateState({ starred: !previous }))) setStarred(previous);
  };

  const statusItems = READING_STATUSES.map((item) => ({
    value: item,
    label: t(`status_${item}`),
  }));
  const ownershipItems = OWNERSHIP_FILTERS.map((value) => ({
    value,
    label: t(`ownership_${value}`),
  }));
  const ratingItems = [
    { value: "none", label: t("noRating") },
    ...[1, 2, 3, 4, 5].map((value) => ({
      value: String(value),
      label: "★".repeat(value),
    })),
  ];

  const addTag = () =>
    run(async () => {
      if (!tag.trim()) return;
      await libraryApi(`/papers/${paper.id}/tags`, {
        method: "POST",
        body: JSON.stringify({ paths: [tag.trim()] }),
      });
      setTag("");
    });

  const upload = async (file: File) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await uploadPdf(paper.id, file);
      if (result.jobId) {
        setMessage(t("extracting"));
        const job = await waitForJob(result.jobId);
        // 抽取任务的 lastError 是后端英文原文，不直接抛给用户
        if (job.status !== "succeeded") {
          toast.add({ title: t("extractFailed"), type: "error" });
          return;
        }
      }
      setMessage(t("uploadDone"));
      router.refresh();
    } catch (caught) {
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <LibraryPanel bodyClassName="px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 hidden text-xs text-muted-foreground sm:inline">{t("ownership")}</span>
          <Select
            items={ownershipItems}
            value={ownership ?? "none"}
            onValueChange={(next) => {
              if (next) void changeOwnership(next);
            }}
          >
            <SelectTrigger disabled={busy} className={controlClass} aria-label={t("ownership")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              {ownershipItems.map((item) => (
                <SelectItem key={item.value} value={item.value} label={item.label}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <span aria-hidden className="hidden h-5 w-px bg-border sm:block" />

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 hidden text-xs text-muted-foreground sm:inline">{t("readingGroup")}</span>
          <Select
            items={statusItems}
            value={status}
            onValueChange={(next) => {
              if (next) void changeStatus(next);
            }}
          >
            <SelectTrigger disabled={busy} className={statusControlClass} aria-label={t("status")}>
              <StatusGlyph
                status={status}
                page={paper.state.progressPage}
                total={paper.counts.pageCount}
                className="pointer-events-none absolute left-1.5"
              />
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              {statusItems.map((item) => (
                <SelectItem key={item.value} value={item.value} label={item.label}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {/* 进度紧跟状态：详情页只有一个状态选择器，进度没有别的落点 */}
          <ProgressLabel page={paper.state.progressPage} total={paper.counts.pageCount} />
          <Select
            items={ratingItems}
            value={rating == null ? "none" : String(rating)}
            onValueChange={(next) => {
              if (!next) return;
              void changeRating(next === "none" ? null : Number(next));
            }}
          >
            <SelectTrigger disabled={busy} className={controlClass} aria-label={t("rating")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              {ratingItems.map((item) => (
                <SelectItem key={item.value} value={item.value} label={item.label}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <button
            type="button"
            data-slot="button"
            disabled={busy}
            aria-pressed={starred}
            onClick={() => void toggleStar()}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-lg border-2 border-input px-2.5 text-sm transition-colors hover:bg-accent disabled:opacity-50",
              starred && "border-amber-400/50 bg-amber-400/10 text-amber-700 dark:text-amber-300",
            )}
          >
            <Star className={cn("size-4", starred && "fill-current")} />
            {t("starred")}
          </button>
        </div>

        <span aria-hidden className="hidden h-5 w-px bg-border sm:block" />

        <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
          <span className="mr-0.5 hidden text-xs text-muted-foreground sm:inline">{t("organizeGroup")}</span>
          <button
            type="button"
            data-slot="button"
            onClick={() => setOrganizeOpen(true)}
            className={buttonVariants({ variant: "outline", size: "default" })}
          >
            <FolderCog data-icon="inline-start" /> {t("organize")}
          </button>
          <datalist id="library-tag-options-detail">
            {tagPaths.map((path) => (
              <option key={path} value={path} />
            ))}
          </datalist>
          <input
            value={tag}
            onChange={(event) => setTag(event.target.value)}
            list="library-tag-options-detail"
            onKeyDown={(event) => {
              // 组字中的 Enter 属于输入法（确认候选词），不能顺带添加标签——
              // 中文标签很常见，判据见 lib/utils/ime.ts
              if (isImeComposing(event.nativeEvent)) return;
              if (event.key === "Enter") void addTag();
            }}
            placeholder={t("addTagPlaceholder")}
            aria-label={t("addTagPlaceholder")}
            className="h-8 w-28 rounded-lg border-2 border-input bg-transparent px-2 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 dark:bg-input/30"
          />
          <button
            type="button"
            data-slot="button"
            disabled={busy || !tag.trim()}
            onClick={() => void addTag()}
            className={buttonVariants({ variant: "outline", size: "default" })}
          >
            {t("addTag")}
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="application/pdf"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void upload(file);
              event.target.value = "";
            }}
          />
          {/* 已经有可读附件时，「阅读」是主操作；没有附件时上传才是唯一该点的那一个 */}
          <button
            type="button"
            data-slot="button"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
            className={cn(
              buttonVariants({ variant: hasFile ? "outline" : "default", size: "default" }),
              "w-full sm:w-auto",
            )}
          >
            {busy ? <Loader2 className="animate-spin" /> : <Upload data-icon="inline-start" />}
            {t("uploadPdf")}
          </button>
        </div>
      </div>
      {message && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {message}
        </p>
      )}
      <OrganizeDialog
        open={organizeOpen}
        onOpenChange={setOrganizeOpen}
        papers={[paper]}
        collections={collections}
        projects={projects}
      />
    </LibraryPanel>
  );
}
