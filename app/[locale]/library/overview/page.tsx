import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { CloudOff } from "lucide-react";

import { BarRows, Donut, OverviewTile, YearBars } from "@/components/library/overview-charts";
import { LibraryEmpty, LibraryError, LibraryPageHeader, LibraryPanel } from "@/components/library/primitives";
import { STATUS_COLOR } from "@/lib/library/status";
import { RetryButton } from "@/components/library/retry-button";
import { TONE_BAR } from "@/lib/design/grade";
import { errorDetail } from "@/lib/library/errors";
import { Link } from "@/lib/i18n/navigation";
import { PAPER_KINDS, READING_STATUSES } from "@/lib/library/constants";
import { compactDate, venueShort } from "@/lib/library/format";
import { flattenCollections } from "@/lib/library/projects";
import {
  getCollectionTree,
  getLibraryStats,
  getTagTree,
  listPapers,
  listWorkspaces,
} from "@/lib/library/server";
import type {
  CollectionNode,
  LibraryStats,
  PaperSummary,
  ResearchWorkspace,
  TagNode,
} from "@/lib/library/types";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  return { title: t("overviewTitle") };
}

/** 归属 → 色（与 OwnershipBadge 同一套：本人蓝 / 同组绿）。 */
const OWNERSHIP_BAR: Record<string, string> = {
  self: "bg-sky-500",
  group: "bg-emerald-500",
  none: "bg-muted-foreground/40",
};

function percent(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 100) : 0;
}

/** 把全部已入库论文拉出来做聚合（后端没有年份 / venue / 等级直方图）。 */
async function loadAllPapers(): Promise<PaperSummary[]> {
  const items: PaperSummary[] = [];
  let cursor: string | undefined;
  // 库里几百篇以内：最多翻 6 页 × 100 篇，够用且不会无限拉
  for (let page = 0; page < 6; page += 1) {
    const result = await listPapers({ limit: 100, sort: "added", cursor });
    items.push(...result.items);
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return items;
}

export default async function LibraryOverviewPage() {
  const t = await getTranslations("library");

  let papers: PaperSummary[] = [];
  let stats: LibraryStats | null = null;
  let collections: CollectionNode[] = [];
  let tags: TagNode[] = [];
  let workspaces: ResearchWorkspace[] = [];
  let error: unknown = null;

  try {
    [stats, collections, tags, workspaces, papers] = await Promise.all([
      getLibraryStats(),
      getCollectionTree(),
      getTagTree(),
      listWorkspaces(),
      loadAllPapers(),
    ]);
  } catch (caught) {
    error = caught;
  }

  if (error) {
    return (
      <LibraryError
        icon={<CloudOff />}
        title={t("backendError")}
        description={t("backendErrorHint")}
        detail={errorDetail(error)}
        action={<RetryButton />}
      />
    );
  }

  const total = papers.length;
  if (total === 0) {
    return (
      <>
        <LibraryPageHeader title={t("overviewTitle")} description={t("overviewHint")} />
        <LibraryEmpty icon={<CloudOff />} title={t("emptyTitle")} description={t("emptyBody")} />
      </>
    );
  }

  /* ----------------------------- 聚合 ----------------------------- */

  const byStatus = READING_STATUSES.map((status) => ({
    key: status,
    label: t(`status_${status}`),
    value: papers.filter((paper) => paper.state.status === status).length,
    color: STATUS_COLOR[status] ?? "var(--color-muted-foreground)",
    href: `/library?status=${status}`,
  }));

  const withPdf = papers.filter((paper) => paper.counts.pdfFiles > 0).length;
  const withSnapshot = papers.filter((paper) => paper.counts.webSnapshots > 0).length;
  const annotated = papers.filter((paper) => paper.counts.annotations > 0).length;
  const starred = papers.filter((paper) => paper.state.starred).length;
  const rated = papers.filter((paper) => paper.state.rating).length;
  const citedBy = papers.reduce((sum, paper) => sum + (paper.counts.citedBy ?? 0), 0);

  const yearCounts = new Map<number, number>();
  for (const paper of papers) {
    yearCounts.set(paper.year, (yearCounts.get(paper.year) ?? 0) + 1);
  }
  const byYear = [...yearCounts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([year, value]) => ({
      key: String(year),
      label: `'${String(year).slice(-2)}`,
      fullLabel: String(year),
      value,
      href: `/library?year=${year}`,
    }));

  const ccfCounts = new Map<string, number>();
  const casCounts = new Map<string, number>();
  for (const paper of papers) {
    const ccf = paper.evaluation.ccf?.level ?? "none";
    ccfCounts.set(ccf, (ccfCounts.get(ccf) ?? 0) + 1);
    const cas = paper.evaluation.cas?.level ?? "none";
    casCounts.set(cas, (casCounts.get(cas) ?? 0) + 1);
  }
  const gradeRows = (counts: Map<string, number>, levels: string[], prefix: "ccf" | "cas") =>
    [...levels, "none"].map((level) => ({
      key: `${prefix}-${level}`,
      label: level === "none" ? t("ovNone") : prefix === "ccf" ? `CCF-${level}` : t("casZoneBadge", { zone: level }),
      value: counts.get(level) ?? 0,
      // 等级色板来自 lib/design/grade.ts（与 /ccf · /venues 同一套）
      barClass:
        level === "none"
          ? "bg-muted-foreground/35"
          : (TONE_BAR[prefix === "ccf" ? ({ A: "red", B: "blue", C: "emerald" } as const)[level] ?? "neutral" : ({ "1": "red", "2": "blue", "3": "emerald", "4": "amber" } as const)[level] ?? "neutral"] ?? "bg-border"),
      href: level === "none" ? undefined : `/library?${prefix}=${level}`,
    }));

  const byKind = PAPER_KINDS.map((kind) => ({
    key: kind,
    label: t(`kind_${kind}`),
    value: papers.filter((paper) => paper.kind === kind).length,
    href: `/library?kind=${kind}`,
  })).filter((item) => item.value > 0);

  const byOwnership = (["self", "group", "none"] as const).map((value) => ({
    key: value,
    label: t(`ownership_${value}`),
    value: papers.filter((paper) => (paper.state.ownership ?? "none") === value).length,
    barClass: OWNERSHIP_BAR[value],
    href: `/library?ownership=${value}`,
  }));

  const venueCounts = new Map<string, { id: string; name: string; value: number }>();
  for (const paper of papers) {
    if (!paper.venue) continue;
    const name = paper.venue.abbrev ?? paper.venue.fullName;
    const entry = venueCounts.get(paper.venue.id);
    if (entry) entry.value += 1;
    else venueCounts.set(paper.venue.id, { id: paper.venue.id, name, value: 1 });
  }
  const topVenues = [...venueCounts.values()]
    .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name))
    .slice(0, 10)
    .map((item) => ({
      key: item.id,
      label: item.name,
      value: item.value,
      href: `/library?venue=${item.id}`,
      title: item.name,
    }));

  const collectionRows = flattenCollections(collections)
    .filter((item) => item.totalCount > 0)
    .sort((a, b) => b.totalCount - a.totalCount)
    .map((item) => ({
      key: item.id,
      label: item.name,
      value: item.totalCount,
      href: `/library?collection=${item.id}`,
      title: item.name,
    }));

  const tagRows: { key: string; label: string; value: number; href: string; title: string }[] = [];
  const walkTags = (nodes: TagNode[]) => {
    for (const node of nodes) {
      if (node.paperCount > 0) {
        tagRows.push({
          key: node.id,
          label: node.name,
          value: node.paperCount,
          href: `/library?tag=${encodeURIComponent(node.path)}`,
          title: node.path,
        });
      }
      walkTags(node.children);
    }
  };
  walkTags(tags);
  tagRows.sort((a, b) => b.value - a.value);

  const workspaceRows = workspaces
    .filter((workspace) => workspace.paperCount > 0)
    .sort((a, b) => b.pendingCount - a.pendingCount)
    .map((workspace) => ({
      key: workspace.id,
      label: workspace.name,
      value: workspace.pendingCount,
      href: `/library/workspaces/${workspace.id}`,
      title: workspace.name,
    }));

  const recent = papers.slice(0, 8);
  const stagedTotal = stats?.staged ?? workspaces.reduce((sum, item) => sum + item.pendingCount, 0);

  /* ----------------------------- 渲染 ----------------------------- */

  return (
    <div className="min-w-0 space-y-4">
      <LibraryPageHeader title={t("overviewTitle")} description={t("overviewHint")} />

      {/* 顶部大数字：与页头概览条同源的数据，但在这里给出占比与去向 */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <OverviewTile
          value={total}
          label={t("ovPapers")}
          hint={t("ovPapersHint", { staged: stagedTotal })}
          href="/library"
        />
        <OverviewTile
          value={byStatus.find((item) => item.key === "unread")?.value ?? 0}
          label={t("status_unread")}
          hint={t("ovUnreadHint", {
            percent: percent(byStatus.find((item) => item.key === "unread")?.value ?? 0, total),
          })}
          href="/library?status=unread"
        />
        <OverviewTile
          value={byStatus.find((item) => item.key === "reading")?.value ?? 0}
          label={t("status_reading")}
          hint={t("ovReadingHint")}
          href="/library?status=reading"
        />
        <OverviewTile
          value={withPdf}
          label={t("ovWithPdf")}
          hint={t("ovWithPdfHint", { percent: percent(withPdf, total) })}
          href="/library?pdf=1"
        />
        <OverviewTile
          value={stagedTotal}
          label={t("ovStaged")}
          hint={t("ovStagedHint", { count: workspaces.length })}
          href="/library?staged=1"
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <LibraryPanel title={t("ovStatus")} count={total}>
          <Donut
            segments={byStatus}
            total={total}
            centerLabel={t("ovPapers")}
            emptyLabel={t("ovEmpty")}
          />
        </LibraryPanel>

        <LibraryPanel title={t("ovReadability")}>
          <BarRows
            total={total}
            items={[
              {
                key: "pdf",
                label: t("ovWithPdf"),
                value: withPdf,
                href: "/library?pdf=1",
                barClass: "bg-foreground/55",
              },
              {
                key: "text",
                label: t("ovTextIndexed"),
                value: stats?.textIndexed ?? withPdf,
                barClass: "bg-foreground/40",
              },
              {
                key: "snapshot",
                label: t("ovWebPages"),
                value: withSnapshot,
                href: "/library?kind=web",
                barClass: "bg-foreground/40",
              },
              {
                key: "annotated",
                label: t("ovAnnotated"),
                value: annotated,
                barClass: "bg-amber-500",
              },
              {
                key: "starred",
                label: t("starred"),
                value: starred,
                href: "/library?starred=1",
                barClass: "bg-amber-400",
              },
              {
                key: "rated",
                label: t("ovRated"),
                value: rated,
                barClass: "bg-foreground/30",
              },
              {
                key: "citedBy",
                label: t("ovCitedBy"),
                value: citedBy,
                barClass: "bg-foreground/30",
              },
            ]}
            emptyLabel={t("ovEmpty")}
          />
        </LibraryPanel>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <LibraryPanel title={t("ovYear")} count={byYear.length}>
          <YearBars items={byYear} emptyLabel={t("ovEmpty")} valueLabel={t("ovPapersUnit")} />
        </LibraryPanel>

        <LibraryPanel title={t("ovGrade")}>
          <div className="space-y-4">
            <div>
              <p className="mb-2 text-xs font-medium text-muted-foreground">{t("ccf")}</p>
              <BarRows
                total={total}
                items={gradeRows(ccfCounts, ["A", "B", "C"], "ccf")}
                emptyLabel={t("ovEmpty")}
              />
            </div>
            <div>
              <p className="mb-2 text-xs font-medium text-muted-foreground">{t("cas")}</p>
              <BarRows
                total={total}
                items={gradeRows(casCounts, ["1", "2", "3", "4"], "cas")}
                emptyLabel={t("ovEmpty")}
              />
            </div>
          </div>
        </LibraryPanel>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <LibraryPanel title={t("ovKind")}>
          <BarRows total={total} items={byKind} emptyLabel={t("ovEmpty")} />
        </LibraryPanel>
        <LibraryPanel title={t("ovOwnership")}>
          <BarRows total={total} items={byOwnership} emptyLabel={t("ovEmpty")} />
        </LibraryPanel>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <LibraryPanel title={t("ovVenue")} count={venueCounts.size}>
          <BarRows
            total={total}
            items={topVenues}
            valueLabel={t("ovPapersUnit")}
            emptyLabel={t("ovNoVenue")}
            labelClass="w-36"
          />
        </LibraryPanel>
        <LibraryPanel title={t("collections")} count={collectionRows.length}>
          <BarRows
            items={collectionRows}
            valueLabel={t("ovPapersUnit")}
            emptyLabel={t("noCollections")}
            labelClass="w-32"
          />
        </LibraryPanel>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <LibraryPanel title={t("tags")} count={tagRows.length}>
          <BarRows
            items={tagRows.slice(0, 10)}
            valueLabel={t("ovPapersUnit")}
            emptyLabel={t("noTags")}
            labelClass="w-32"
          />
        </LibraryPanel>
        <LibraryPanel title={t("researchWorkspaces")} count={workspaceRows.length}>
          <BarRows
            items={workspaceRows}
            valueLabel={t("ovPapersUnit")}
            emptyLabel={t("noWorkspaces")}
            labelClass="w-36"
          />
        </LibraryPanel>
      </div>

      <LibraryPanel title={t("ovRecent")} count={recent.length}>
        <ul className="divide-y">
          {recent.map((paper) => (
            <li key={paper.id} className="flex items-baseline gap-3 py-2 first:pt-0 last:pb-0">
              <Link
                href={`/library/papers/${paper.id}`}
                className="min-w-0 flex-1 truncate text-sm transition-colors hover:underline hover:underline-offset-2"
                title={paper.title}
              >
                {paper.title}
              </Link>
              <span className="hidden w-40 shrink-0 truncate text-xs text-muted-foreground sm:block">
                {venueShort(paper.venue, paper.year) ?? t(`kind_${paper.kind}`)}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {compactDate(paper.createdAt)}
              </span>
            </li>
          ))}
        </ul>
      </LibraryPanel>
    </div>
  );
}
