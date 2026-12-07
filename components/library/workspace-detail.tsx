"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ArrowLeft, Check, FileText, FlaskConical, MessageSquareText, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Attachments, PaperMeta, VenueCell } from "@/components/library/paper-table";
import { LibraryEmpty, LibraryPageHeader, LibraryPanel } from "@/components/library/primitives";
import { ProgressLabel } from "@/components/library/reading-progress";
import { RowCheckbox } from "@/components/library/row-checkbox";
import { WorkspaceAddPapersButton } from "@/components/library/project-add-papers";
import { WorkspaceEditDialog } from "@/components/library/workspace-edit-dialog";
import { toast } from "@/components/ui/toast";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import { compactDate } from "@/lib/library/format";
import type {
  PaperSummary,
  ResearchWorkspaceDetail,
  ResearchWorkspacePaper,
} from "@/lib/library/types";
import { cn } from "@/lib/utils";

/** 正文抽取状态的色调：全部静态写出（Tailwind 扫不到模板串拼出来的类名）。 */
const TEXT_STATUS_TONE: Record<string, string> = {
  pending: "bg-muted text-muted-foreground",
  extracted: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  ocr_needed: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  failed: "bg-destructive/10 text-destructive",
};

/**
 * 工作区里的「文件」列：这是工作区的分诊信号 —— 这篇有没有 PDF、正文抽出来了没有。
 * `pdfCount` / `textStatus` 来自工作区接口（此前前端拿到却丢掉）；有 summary 时
 * 再叠加 `Attachments` 的网页快照 / 批注与阅读进度（`12/30 页`，与列表同一套）。
 */
function WorkspaceFiles({
  paper,
  workspacePaper,
}: {
  paper: PaperSummary | null;
  workspacePaper: ResearchWorkspacePaper;
}) {
  const t = useTranslations("library");
  const status = workspacePaper.textStatus;
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs tabular-nums text-muted-foreground">
      {paper ? (
        <Attachments paper={paper} />
      ) : workspacePaper.pdfCount > 0 ? (
        <span className="inline-flex items-center gap-1" title={t("files")}>
          <FileText className="size-3.5" /> {workspacePaper.pdfCount}
        </span>
      ) : (
        <span className="text-muted-foreground/40">—</span>
      )}
      {paper && (
        <ProgressLabel page={paper.state.progressPage} total={paper.counts.pageCount} />
      )}
      {status && (
        <span className={cn("rounded px-1.5 py-0.5", TEXT_STATUS_TONE[status])}>
          {t(`textStatus_${status}`)}
        </span>
      )}
    </div>
  );
}

/** 工作区详情：页头用统一的 `LibraryPageHeader`，论文列表沿用「全部文献」的行解剖
 *  （14px 标题、作者/标签/附件、`缩写 'YY`、添加日期），只在最后一列换成工作区动作。 */
export function WorkspaceDetail({
  workspace,
  papers,
}: {
  workspace: ResearchWorkspaceDetail;
  papers: PaperSummary[];
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [discardRefs, setDiscardRefs] = useState<string[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const pending = workspace.papers.filter((paper) => !paper.promoted);
  const closed = workspace.closedAt !== null;
  const pendingIds = pending.map((paper) => paper.paperId);
  const selectedPending = pendingIds.filter((id) => selected.has(id));
  const allSelected = pendingIds.length > 0 && selectedPending.length === pendingIds.length;
  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(pendingIds));
  };
  const summaryById = new Map(papers.map((paper) => [paper.id, paper]));
  const rows = workspace.papers.map((workspacePaper) => ({
    workspacePaper,
    paper: summaryById.get(workspacePaper.paperId) ?? null,
  }));

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    try {
      await action();
      setSelected(new Set());
      router.refresh();
    } catch (caught) {
      // 批量动作失败必须让用户知道（静默失败会让人以为已经转入/丢弃）
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  const promote = (refs: string[]) =>
    run("promote", async () => {
      await libraryApi(`/workspaces/${workspace.id}/promote`, {
        method: "POST",
        body: JSON.stringify({ paperRefs: refs }),
      });
    });

  const discard = (refs: string[]) =>
    run("discard", async () => {
      await libraryApi(`/workspaces/${workspace.id}/discard`, {
        method: "POST",
        body: JSON.stringify({ paperRefs: refs }),
      });
      setDiscardRefs(null);
    });

  const closeWorkspace = () =>
    run("close", async () => {
      await libraryApi(`/workspaces/${workspace.id}/close`, {
        method: "POST",
        body: JSON.stringify({ discardUnpromoted: false }),
      });
    });

  const rowActions = (paper: ResearchWorkspacePaper) => {
    if (paper.promoted) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs font-medium text-muted-foreground">
          <Check className="size-3" aria-hidden /> {t("promoted")}
        </span>
      );
    }
    if (closed) {
      return (
        <span className="inline-flex items-center rounded-full border px-2 py-1 text-xs text-muted-foreground">
          {t("workspacePendingBadge")}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={(event) => {
            event.stopPropagation();
            void promote([paper.paperId]);
          }}
          disabled={busy !== null}
        >
          {t("promote")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={(event) => {
            event.stopPropagation();
            setDiscardRefs([paper.paperId]);
          }}
          disabled={busy !== null}
          className="text-muted-foreground hover:text-destructive"
        >
          {t("discard")}
        </Button>
      </span>
    );
  };

  return (
    <div className="min-w-0">
      <Link
        href="/library?staged=1"
        className="mb-2 inline-flex items-center gap-1.5 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
      >
        <ArrowLeft className="size-3.5" aria-hidden /> {t("backToWorkspaces")}
      </Link>

      <LibraryPageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-words">{workspace.name}</span>
            {closed && (
              <span className="shrink-0 rounded border px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
                {t("workspaceClosed")}
              </span>
            )}
          </span>
        }
        description={workspace.description ?? undefined}
        meta={
          <span className="tabular-nums">
            {t("workspaceStats", {
              total: workspace.paperCount,
              pending: workspace.pendingCount,
            })}
          </span>
        }
      />

      {/* 动作单独一行（自带 flex-wrap）：320px 下五个按钮放进页头右列会把页面撑出
          横向溢出。整行统一 h-7，与列表页页头的动作同高。 */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {!closed &&
          (selectedPending.length > 0 ? (
            <>
              <Button
                type="button"
                size="sm"
                onClick={() => void promote(selectedPending)}
                disabled={busy !== null}
              >
                <Check data-icon="inline-start" /> {t("promoteSelected", { count: selectedPending.length })}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDiscardRefs(selectedPending)}
                disabled={busy !== null}
              >
                <Trash2 data-icon="inline-start" /> {t("discardSelected", { count: selectedPending.length })}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setSelected(new Set())}
                disabled={busy !== null}
              >
                {t("clearSelection")}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                size="sm"
                onClick={() => void promote(pendingIds)}
                disabled={busy !== null || pendingIds.length === 0}
              >
                <Check data-icon="inline-start" /> {t("promoteAll")}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDiscardRefs(pendingIds)}
                disabled={busy !== null || pendingIds.length === 0}
              >
                <Trash2 data-icon="inline-start" /> {t("discardAll")}
              </Button>
            </>
          ))}
        {!closed && <WorkspaceAddPapersButton workspaceId={workspace.id} />}
        <WorkspaceEditDialog workspace={workspace} />
        {!closed && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void closeWorkspace()}
            disabled={busy !== null || workspace.pendingCount > 0}
            title={workspace.pendingCount > 0 ? t("closeWorkspaceHint") : undefined}
          >
            {t("closeWorkspace")}
          </Button>
        )}
      </div>

      <LibraryPanel bodyClassName="p-0">
        {workspace.papers.length === 0 ? (
          <LibraryEmpty
            icon={<FlaskConical />}
            title={t("workspaceEmpty")}
            description={t("workspaceEmptyHint")}
            className="border-0 py-10"
          />
        ) : (
          <>
            {/* 桌面：和「全部文献」同样的表格列；最后一列放工作区动作 */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[760px] border-collapse text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="w-8 px-2 py-2.5">
                      <RowCheckbox
                        checked={allSelected}
                        onChange={toggleAll}
                        label={t("selectAllPage")}
                      />
                    </th>
                    <th className="px-4 py-2.5 font-medium whitespace-nowrap">{t("paper")}</th>
                    <th className="w-[150px] px-3 py-2.5 font-medium whitespace-nowrap">
                      {t("venueColumn")}
                    </th>
                    <th className="w-[130px] px-3 py-2.5 font-medium whitespace-nowrap">
                      {t("files")}
                    </th>
                    <th className="hidden w-[96px] px-3 py-2.5 font-medium whitespace-nowrap lg:table-cell">
                      {t("addedColumn")}
                    </th>
                    <th className="w-[200px] px-4 py-2.5 text-right font-medium whitespace-nowrap">
                      {t("workspaceActions")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ workspacePaper, paper }) => (
                    <tr
                      key={workspacePaper.paperId}
                      onClick={(event) => {
                        if ((event.target as HTMLElement).closest("a,button,input,select,label")) {
                          return;
                        }
                        router.push(
                          `/library/papers/${paper?.id ?? workspacePaper.citekey}`,
                        );
                      }}
                      className="group cursor-pointer border-b border-border/70 align-top transition-colors last:border-b-0 hover:bg-accent/50"
                    >
                      <td className="px-2 py-3">
                        {!workspacePaper.promoted ? (
                          <RowCheckbox
                            checked={selected.has(workspacePaper.paperId)}
                            onChange={() => toggle(workspacePaper.paperId)}
                            label={`${t("select")} ${paper?.title ?? workspacePaper.title}`}
                          />
                        ) : null}
                      </td>
                      <td className="px-4 py-3">
                        <Link
                          href={`/library/papers/${paper?.id ?? workspacePaper.citekey}`}
                          title={paper?.title ?? workspacePaper.title}
                          className="line-clamp-2 min-w-0 text-sm font-medium leading-[1.45] transition-colors hover:text-foreground hover:underline hover:underline-offset-2"
                        >
                          {paper?.title ?? workspacePaper.title}
                        </Link>
                        {paper ? (
                          <PaperMeta paper={paper} showStaged={false} linkable={false} />
                        ) : (
                          <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                            {workspacePaper.year} · {workspacePaper.citekey}
                          </p>
                        )}
                        {workspacePaper.note && (
                          <p
                            className="mt-1.5 flex items-start gap-1.5 text-xs text-muted-foreground"
                            title={workspacePaper.note}
                          >
                            <MessageSquareText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />
                            <span className="line-clamp-2">{workspacePaper.note}</span>
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        {paper ? (
                          <VenueCell paper={paper} />
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            {`${t(`kind_${workspacePaper.kind}`)} '${String(workspacePaper.year).slice(-2)}`}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <WorkspaceFiles paper={paper} workspacePaper={workspacePaper} />
                      </td>
                      <td className="hidden px-3 py-3 lg:table-cell">
                        <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                          {paper ? compactDate(paper.createdAt) : "—"}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">{rowActions(workspacePaper)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* 移动端：同一套信息，动作落在卡片底部 */}
            <ul className="divide-y md:hidden">
              {rows.map(({ workspacePaper, paper }) => (
                <li key={workspacePaper.paperId} className="space-y-2 p-4">
                  {!workspacePaper.promoted && (
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <RowCheckbox
                        checked={selected.has(workspacePaper.paperId)}
                        onChange={() => toggle(workspacePaper.paperId)}
                        label={`${t("select")} ${paper?.title ?? workspacePaper.title}`}
                      />
                      {t("select")}
                    </div>
                  )}
                  <Link
                    href={`/library/papers/${paper?.id ?? workspacePaper.citekey}`}
                    className="block text-sm font-medium leading-[1.45]"
                  >
                    {paper?.title ?? workspacePaper.title}
                  </Link>
                  {paper ? (
                    <PaperMeta paper={paper} showStaged={false} linkable={false} stacked />
                  ) : (
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {workspacePaper.year} · {workspacePaper.citekey}
                    </p>
                  )}
                  {workspacePaper.note && (
                    <p
                      className="flex items-start gap-1.5 text-xs text-muted-foreground"
                      title={workspacePaper.note}
                    >
                      <MessageSquareText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />
                      <span className="line-clamp-2">{workspacePaper.note}</span>
                    </p>
                  )}
                  {paper ? (
                    <VenueCell paper={paper} compact />
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {`${t(`kind_${workspacePaper.kind}`)} '${String(workspacePaper.year).slice(-2)}`}
                    </p>
                  )}
                  <WorkspaceFiles paper={paper} workspacePaper={workspacePaper} />
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span className="text-xs tabular-nums text-muted-foreground/60">
                      {paper ? compactDate(paper.createdAt) : ""}
                    </span>
                    {rowActions(workspacePaper)}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </LibraryPanel>

      <Dialog
        open={discardRefs !== null}
        onOpenChange={(next) => {
          if (!next) setDiscardRefs(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("discardConfirmTitle", { name: workspace.name })}</DialogTitle>
            <DialogDescription>{t("discardConfirmHint")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDiscardRefs(null)}
              disabled={busy !== null}
            >
              {t("cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => discardRefs && void discard(discardRefs)}
              disabled={busy !== null}
            >
              {t("discard")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
