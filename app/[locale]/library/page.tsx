import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { ArrowLeft, ArrowRight, CloudOff, FileQuestion } from "lucide-react";

import { ManageTrigger } from "@/components/library/library-manage-context";
import { LibraryToolbar } from "@/components/library/library-toolbar";
import { PaperTable } from "@/components/library/paper-table";
import { FulltextResults } from "@/components/library/fulltext-results";
import { ProjectAddPapersButton } from "@/components/library/project-add-papers";
import { RetryButton } from "@/components/library/retry-button";
import { LibraryEmpty, LibraryError, LibraryPageHeader } from "@/components/library/primitives";
import { buttonVariants } from "@/components/ui/button";
import { OWNERSHIP_FILTERS, READING_STATUSES } from "@/lib/library/constants";
import { filterParamFromParams } from "@/lib/library/filters";
import { errorDetail } from "@/lib/library/errors";
import { Link } from "@/lib/i18n/navigation";
import {
  PaperdbError,
  fulltextSearch,
  getCollectionTree,
  getProject,
  getProjectPapers,
  getView,
  listPapers,
} from "@/lib/library/server";
import type { CollectionNode, FulltextSearch, PaperPage, Project } from "@/lib/library/types";
import { flattenCollections } from "@/lib/library/projects";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** 标签页标题：文献库各子页各自声明标题，由 locale 布局的 `%s | Yu Shaoyuan` 模板拼接。 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  return { title: t("title") };
}

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** 在集合树里找名字：打开某个集合时标题应显示集合名，而不是泛泛的「集合」 */
function findCollection(nodes: CollectionNode[], id: string): CollectionNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const found = findCollection(node.children, id);
    if (found) return found;
  }
  return undefined;
}

export default async function LibraryPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const q = one(params.q);
  const view = one(params.view);
  const project = one(params.project);
  const collection = one(params.collection);
  const tag = one(params.tag);
  // 只接受服务端支持的阅读状态：旧书签 / 手改 URL 里的 reviewed/archived
  // 会让 paperdb 直接 422，整页变成「后端连接失败」——静默忽略更合理。
  const rawStatus = one(params.status);
  const status =
    rawStatus && (READING_STATUSES as readonly string[]).includes(rawStatus)
      ? rawStatus
      : undefined;
  const starred = one(params.starred) === "1";
  const unfiled = one(params.unfiled) === "1";
  const withStaged = one(params.staged) === "1";
  // 只接受服务端认识的归属值；手改 URL 里写错时忽略，而不是让整页 422。
  const rawOwnership = one(params.ownership);
  const ownership =
    rawOwnership && (OWNERSHIP_FILTERS as readonly string[]).includes(rawOwnership)
      ? rawOwnership
      : undefined;
  const kind = one(params.kind);
  const year = one(params.year);
  const rawSort = one(params.sort);
  const sort =
    rawSort && ["added", "year", "title", "updated"].includes(rawSort) ? rawSort : "added";
  const venueId = one(params.venue);
  const cursor = one(params.cursor);
  const layout = one(params.layout) === "cards" ? "cards" : "table";
  const mode = one(params.mode) === "fulltext" ? "fulltext" : "papers";
  // 只有 DSL 能表达的维度（CCF 等级 / 中科院分区 / 有无 PDF / Top）编码进 filter
  const filter = filterParamFromParams({
    ccf: one(params.ccf),
    cas: one(params.cas),
    pdf: one(params.pdf),
    top: one(params.top),
  });
  const t = await getTranslations("library");

  let page: PaperPage = { items: [], nextCursor: null, hasMore: false };
  let fulltext: FulltextSearch | null = null;
  let error: string | null = null;
  let notFound: "project" | "view" | null = null;
  let heading: string = t("allPapers");
  let activeCollection: CollectionNode | undefined;
  let projectInfo: Project | null = null;
  let projectCollectionNames: string[] = [];

  try {
    if (mode === "fulltext" && q) {
      // 全文检索（PDF 页 + 网页快照正文）：此前后端有、前端从未接入
      fulltext = await fulltextSearch(q, 30);
    } else if (project) {
      const data = await getProject(project);
      projectInfo = data;
      heading = data.name;
      if (data.collectionIds.length > 0) {
        const tree = await getCollectionTree().catch(() => [] as CollectionNode[]);
        const names = new Map(flattenCollections(tree).map((item) => [item.id, item.name]));
        projectCollectionNames = data.collectionIds.map((id) => names.get(id) ?? id.slice(0, 8));
      }
      page = await getProjectPapers(project, {
        q,
        collection,
        tag,
        status,
        kind,
        starred: starred || undefined,
        unfiled: unfiled || undefined,
        ownership,
        year: year ? Number(year) : undefined,
        sort,
        cursor,
      });
    } else if (view) {
      const data = await getView(view);
      heading = data.name;
      page = await listPapers({
        view,
        q,
        status,
        kind,
        starred: starred || undefined,
        unfiled: unfiled || undefined,
        ownership,
        year: year ? Number(year) : undefined,
        sort,
        cursor,
      });
    } else {
      page = await listPapers({
        q,
        collection,
        tag,
        status,
        kind,
        venueId,
        starred: starred || undefined,
        unfiled: unfiled || undefined,
        ownership,
        includeStaged: withStaged || undefined,
        filter,
        year: year ? Number(year) : undefined,
        sort,
        cursor,
      });
      if (unfiled) heading = t("unfiled");
      else if (starred) heading = t("starred");
      else if (withStaged) heading = t("withStaged");
      else if (tag) heading = `#${tag}`;
      else if (q) heading = `${t("searchResults")}: ${q}`;
      else if (collection) {
        const tree = await getCollectionTree().catch(() => [] as CollectionNode[]);
        activeCollection = findCollection(tree, collection);
        heading = activeCollection?.name ?? t("collection");
      }
      // 按 venue 筛选时标题给出会议/期刊名（列表里所有行同属一个 venue，取第一行即可）
      if (venueId && page.items[0]?.venue?.id === venueId) {
        heading = page.items[0].venue.abbrev ?? page.items[0].venue.fullName;
      }
      if (status) heading = `${heading} · ${t(`status_${status}`)}`;
      if (ownership) heading = `${heading} · ${t(`ownership_${ownership}`)}`;
    }
  } catch (caught) {
    if (caught instanceof PaperdbError && caught.status === 404) {
      notFound = project ? "project" : view ? "view" : null;
    }
    if (!notFound) {
      error = caught instanceof PaperdbError ? caught.message : t("backendError");
    }
  }

  // 有关键字/筛选条件时，空结果不能提示「还没有文献」（会误导成库是空的）
  const hasFilters = Boolean(
    q ||
      collection ||
      tag ||
      status ||
      kind ||
      year ||
      starred ||
      unfiled ||
      ownership ||
      view ||
      withStaged ||
      venueId ||
      filter,
  );

  // cursor 分页只能向前；trail 记录走过的 cursor，才能让「上一页」真的回上一页。
  const trail = (one(params.trail) ?? "").split(",").filter(Boolean);
  const prevCursor = trail.length > 0 ? trail[trail.length - 1] : null;
  const prevTrail = trail.slice(0, -1);

  const baseParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    const item = one(value);
    if (item && key !== "cursor" && key !== "trail") baseParams.set(key, item);
  }

  const nextParams = new URLSearchParams(baseParams);
  if (page.nextCursor) {
    nextParams.set("cursor", page.nextCursor);
    const nextTrail = cursor ? [...trail, cursor] : trail;
    if (nextTrail.length > 0) nextParams.set("trail", nextTrail.join(","));
  }

  const prevParams = new URLSearchParams(baseParams);
  if (prevCursor) {
    prevParams.set("cursor", prevCursor);
    if (prevTrail.length > 0) prevParams.set("trail", prevTrail.join(","));
  }

  if (notFound) {
    return (
      <LibraryEmpty
        icon={<FileQuestion />}
        title={t(notFound === "project" ? "projectNotFound" : "viewNotFound")}
        description={t(notFound === "project" ? "projectNotFoundHint" : "viewNotFoundHint")}
        action={
          <Link
            href="/library"
            data-slot="button"
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <ArrowLeft data-icon="inline-start" /> {t("backToLibrary")}
          </Link>
        }
      />
    );
  }

  // 后端不可用时不要渲染工具栏/「共 0 篇」/空列表：那会让「连不上」看起来像
  // 「文献库是空的」。只给一张带重试的错误态。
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

  const showCount = !fulltext && (hasFilters || page.hasMore || Boolean(cursor));
  if (fulltext) heading = t("fulltextHeading", { query: q ?? "" });

  return (
    <div className="min-w-0">
      <LibraryPageHeader
        title={heading}
        description={activeCollection?.description ?? undefined}
        meta={
          <>
            {showCount && (
              <span className="tabular-nums">{t("pageHint", { count: page.items.length })}</span>
            )}
            {activeCollection && (
              <>
                {showCount && <span aria-hidden className="mx-1.5">·</span>}
                <a
                  href={`/api/library/collections/${activeCollection.id}/bibtex`}
                  className="underline decoration-border underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground/40"
                >
                  {t("downloadBibtex")}
                </a>
                <span aria-hidden className="mx-1.5">·</span>
                <Link
                  href="/library/collections"
                  className="underline decoration-border underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground/40"
                >
                  {t("manageCollections")}
                </Link>
              </>
            )}
            {projectInfo && (
              <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                {projectInfo.description && (
                  <span className="min-w-0 max-w-[52ch] truncate" title={projectInfo.description}>
                    {projectInfo.description}
                  </span>
                )}
                <span className="min-w-0">
                  {t("projectCollectionsLabel")}：
                  {projectCollectionNames.length > 0
                    ? projectCollectionNames.join("、")
                    : t("projectNoCollections")}
                </span>
                <ManageTrigger
                  kind="projects"
                  className="shrink-0 underline decoration-border underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground/40"
                >
                  {t("manageProjects")}
                </ManageTrigger>
              </div>
            )}
          </>
        }
        actions={
          <>
            {projectInfo && (
              <a
                href={`/api/library/projects/${projectInfo.id}/bibtex`}
                data-slot="button"
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                {t("downloadBibtex")}
              </a>
            )}
            {projectInfo && <ProjectAddPapersButton projectId={projectInfo.id} />}
          </>
        }
      />

      {/* 工具栏与结果共用一张卡（中间一条分隔线）：标题、筛选、表格三层圆角框
          互相打架是上一版最显眼的粗糙处。 */}
      <div className="overflow-hidden rounded-xl border bg-card">
        <div className="border-b px-3 py-2.5 sm:px-4">
          <LibraryToolbar currentYear={new Date().getUTCFullYear()} />
        </div>
        {fulltext ? (
          <FulltextResults result={fulltext} query={q ?? ""} />
        ) : (
          <PaperTable items={page.items} filtered={hasFilters} layout={layout} />
        )}
      </div>

      {(cursor || page.nextCursor) && !fulltext && (
        <div className="mt-4 flex items-center justify-between gap-3">
          {cursor ? (
            <Link
              href={`/library${prevParams.size ? `?${prevParams.toString()}` : ""}`}
              data-slot="button"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <ArrowLeft data-icon="inline-start" /> {t("previousPage")}
            </Link>
          ) : (
            <span />
          )}
          {page.nextCursor && (
            <Link
              href={`/library?${nextParams.toString()}`}
              data-slot="button"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              {t("nextPage")} <ArrowRight data-icon="inline-end" />
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
