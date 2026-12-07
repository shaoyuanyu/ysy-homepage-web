import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import {
  ArrowLeft,
  BookOpen,
  CloudOff,
  Download,
  ExternalLink,
  FileQuestion,
  FileText,
  Globe,
} from "lucide-react";

import { CopyCitekeyButton } from "@/components/library/copy-bibtex";
import { OwnershipBadge } from "@/components/library/ownership-badge";
import { PaperActions, PaperHeaderActions } from "@/components/library/paper-actions";
import { PaperCollections } from "@/components/library/paper-collections";
import { PaperProjects } from "@/components/library/paper-projects";
import { PaperTags } from "@/components/library/paper-tags";
import {
  CasBadge,
  CcfBadge,
  GradeBadges,
  LibraryEmpty,
  LibraryError,
  LibraryRail,
  MetaList,
  RailSection,
} from "@/components/library/primitives";
import { SnapshotUpload } from "@/components/library/snapshot-upload";
import { buttonVariants } from "@/components/ui/button";
import { casZoneTextClass } from "@/lib/design/grade";
import { Link } from "@/lib/i18n/navigation";
import { errorDetail } from "@/lib/library/errors";
import { authorLine, bytesLabel, compactDate, domainOf, venueLine } from "@/lib/library/format";
import {
  PaperdbError,
  getAnnotations,
  getCitations,
  getCollectionTree,
  getPaper,
  getPaperFiles,
  getPaperSnapshots,
  getReferences,
  listProjects,
} from "@/lib/library/server";
import {
  buildCollectionSubtrees,
  projectMembership,
  type ProjectMembership,
} from "@/lib/library/projects";
import type {
  Annotation,
  CitationItem,
  CollectionNode,
  PaperDetail,
  Project,
  WebSnapshot,
} from "@/lib/library/types";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

/* ------------------------------------------------------------------ *
 * 详情页的信息架构
 *
 * 研究者打开一篇论文要问的是四件事：它是什么（页头）、我读没读/归没归类
 * （操作条）、它说了什么（摘要）、我能不能读/读过什么（文件 · 批注 · 引用）。
 * 所以：页头只留题名与「阅读」，低频且破坏性的操作收进「⋯」；右栏是
 * 「查证」用的元数据与等级，不占首屏主列。
 * ------------------------------------------------------------------ */

/** 标识符 → 外部链接（只映射格式确定的 scheme；S2 的哈希没有稳定 URL 规则） */
function identifierHref(scheme: string, value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  switch (scheme.toLowerCase()) {
    case "doi":
      return `https://doi.org/${v}`;
    case "arxiv":
      return `https://arxiv.org/abs/${v}`;
    case "acl":
      return `https://aclanthology.org/${v}/`;
    case "openalex":
      return `https://openalex.org/${v}`;
    case "dblp":
      return v.startsWith("http") ? v : `https://dblp.org/rec/${v}.html`;
    // kind=web 的规范 URL：本身就是可点击的地址
    case "url":
      return /^https?:\/\//i.test(v) ? v : null;
    default:
      return null;
  }
}

/**
 * 批注颜色 → 左侧 2px 色条（颜色名本身不展示：`yellow/green` 是数据枚举，不是给用户看的文案）。
 *
 * 2026-12-07 主栏重做：此前是「色条 + 整块淡底色」，三五条批注就把卡片铺成几块彩色色块；
 * 现在只留色条，引文就是正文，批注内容本身才是要读的东西。
 */
const annotationBar: Record<string, string> = {
  yellow: "border-amber-400 dark:border-amber-400/70",
  green: "border-emerald-400 dark:border-emerald-400/70",
  blue: "border-sky-400 dark:border-sky-400/70",
  pink: "border-pink-400 dark:border-pink-400/70",
  purple: "border-violet-400 dark:border-violet-400/70",
};

/** 出版日期有时只有年份（`2026`）或年月（`2026-11`）：这种值不能丢进 `Date` 再格式化。 */
function dateish(value: string | null | undefined): string | null {
  if (!value) return null;
  return /^\d{4}(-\d{2}){0,2}$/.test(value.trim()) ? value.trim() : compactDate(value);
}

function flatten(nodes: CollectionNode[], map = new Map<string, string>()): Map<string, string> {
  for (const node of nodes) {
    map.set(node.id, node.name);
    flatten(node.children, map);
  }
  return map;
}

/** 批注按页分组：阅读时的上下文是「这一页我标了什么」，不是创建时间。 */
function groupByPage(annotations: Annotation[]): [number, Annotation[]][] {
  const groups = new Map<number, Annotation[]>();
  for (const annotation of annotations) {
    const bucket = groups.get(annotation.page);
    if (bucket) bucket.push(annotation);
    else groups.set(annotation.page, [annotation]);
  }
  return [...groups.entries()].sort(([left], [right]) => left - right);
}

/** 参考文献 / 被引的条目：年份 + 题名，库内的直接跳过去，库外的给 DOI。 */
function CitationList({ items }: { items: CitationItem[] }) {
  return (
    <ul className="space-y-1.5 text-xs">
      {items.map((item) => {
        const key = item.paper?.id ?? item.external?.id ?? item.source;
        const year = item.paper?.year ?? item.external?.year;
        const title = item.paper?.title ?? item.external?.title ?? "—";
        const linkClass =
          "min-w-0 break-words underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground";
        return (
          <li key={key} className="flex gap-2">
            <span className="w-10 shrink-0 tabular-nums text-muted-foreground">{year ?? "—"}</span>
            {item.inLibrary && item.paper ? (
              <Link href={`/library/papers/${item.paper.id}`} className={linkClass}>
                {title}
              </Link>
            ) : item.external?.doi ? (
              <a
                href={`https://doi.org/${item.external.doi}`}
                target="_blank"
                rel="noreferrer"
                className={linkClass}
              >
                {title}
              </a>
            ) : (
              <span className="min-w-0 break-words">{title}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** 标签页标题用论文题名而非站点首页标题；取不到时退回家常的「论文不存在」。 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; ref: string }>;
}): Promise<Metadata> {
  const { locale, ref } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  try {
    const paper = await getPaper(ref);
    return {
      title: paper.title,
      description: paper.abstract?.replace(/\s+/g, " ").trim().slice(0, 180) || undefined,
    };
  } catch (caught) {
    // 404 才是「论文不存在」；后端故障时退回中性标题，不要误报成文章被删了
    const notFound = caught instanceof PaperdbError && caught.status === 404;
    return { title: notFound ? t("paperNotFound") : t("paper") };
  }
}

export default async function PaperPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; ref: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { locale, ref } = await params;
  const query = await searchParams;
  const rawFrom = Array.isArray(query.from) ? query.from[0] : query.from;
  // 只接受站内列表路径，避免把 from 当成开放重定向。
  const backTo =
    rawFrom && rawFrom.startsWith("/library") && !rawFrom.startsWith("//")
      ? rawFrom
      : "/library";
  const t = await getTranslations("library");
  const isEn = locale === "en";
  /** 中英双名字段：英文界面优先用后端给的英文名。 */
  const localized = (zh: string | null | undefined, en: string | null | undefined) =>
    (isEn ? en || zh : zh) ?? "";

  let paper: PaperDetail;
  try {
    paper = await getPaper(ref);
  } catch (caught) {
    // 404 不是「错误」，是内容不在了：用中性空状态而不是报错块；
    // 其余失败才显示后端原文（小号、等宽），标题与提示走本地化文案。
    const notFound = caught instanceof PaperdbError && caught.status === 404;
    const back = (
      <Link
        href={backTo}
        data-slot="button"
        className={buttonVariants({ variant: "outline", size: "sm" })}
      >
        <ArrowLeft data-icon="inline-start" /> {t("backToLibrary")}
      </Link>
    );
    if (notFound) {
      return (
        <LibraryEmpty
          icon={<FileQuestion />}
          title={t("paperNotFound")}
          description={t("paperNotFoundHint")}
          action={back}
        />
      );
    }
    return (
      <LibraryError
        icon={<CloudOff />}
        title={t("paperLoadFailed")}
        description={t("backendErrorHint")}
        detail={errorDetail(caught)}
        action={back}
      />
    );
  }

  const [files, snapshots, annotations, collections, projects, references, citations] =
    await Promise.all([
      getPaperFiles(paper.id).catch(() => []),
      getPaperSnapshots(paper.id).catch(() => [] as WebSnapshot[]),
      getAnnotations(paper.id).catch(() => []),
      getCollectionTree().catch(() => [] as CollectionNode[]),
      listProjects().catch(() => [] as Project[]),
      getReferences(paper.id).catch(() => ({ items: [], hasMore: false })),
      getCitations(paper.id).catch(() => ({ items: [], hasMore: false })),
    ]);
  const collectionNames = flatten(collections);

  // 网页条目的快照：主版本在前，其余（重新抓取的旧版本）按服务端顺序附后
  const isWeb = paper.kind === "web";
  const orderedSnapshots = [...snapshots].sort(
    (left, right) => Number(right.isPrimary) - Number(left.isPrimary),
  );
  const primarySnapshot = orderedSnapshots[0] ?? null;
  const olderSnapshots = orderedSnapshots.slice(1);
  const snapshotUrl = primarySnapshot ? (primarySnapshot.finalUrl ?? primarySnapshot.url) : null;
  const snapshotDomain = domainOf(snapshotUrl);
  // 阅读器沿用 `from` 链：列表 → 详情 → 阅读器 → 返回时仍回到原来的列表上下文
  const readHref = `/library/papers/${paper.id}/read?from=${encodeURIComponent(
    `/library/papers/${paper.id}${backTo === "/library" ? "" : `?from=${encodeURIComponent(backTo)}`}`,
  )}`;
  const hasFile = files.length > 0 || snapshots.length > 0;

  // 项目归属 = 关联集合（含子集合）∪ 单独置顶；只有置顶的可从论文侧移除。
  // 集合树用来把项目关联的父集合展开成子树，否则子集合里的论文会被误判为“未加入”。
  const collectionSubtrees = buildCollectionSubtrees(collections);
  const projectMemberships: ProjectMembership[] = [];
  for (const project of projects) {
    const membership = projectMembership(paper, project, collectionSubtrees);
    if (membership.member) {
      projectMemberships.push({
        id: project.id,
        name: project.name,
        pinned: membership.pinned,
        viaCollection: membership.viaCollection,
      });
    }
  }

  const authors = authorLine(paper.authors, 20);
  const annotationGroups = groupByPage(annotations);
  const citedBy = paper.counts.citedBy ?? 0;
  const citationsEmpty = references.items.length === 0 && citations.items.length === 0;
  const webUrl = typeof paper.urls?.web === "string" ? paper.urls.web : null;
  const { ccf, cas } = paper.evaluation;
  const casMinorFields = cas?.minorFields ?? [];

  const metaRows = [
    { label: t("venue"), value: paper.venue ? venueLine(paper.venue) : null },
    { label: t("year"), value: String(paper.year) },
    { label: t("volume"), value: paper.volume },
    { label: t("issue"), value: paper.issue },
    { label: t("pages"), value: paper.pages },
    { label: t("published"), value: dateish(paper.publicationDate) },
    { label: t("institution"), value: paper.institution },
    { label: t("citekey"), value: <CopyCitekeyButton citekey={paper.citekey} /> },
    // 绝大多数条目是英文论文：语言只有在不是 en 时才是信息
    ...(paper.language && paper.language !== "en"
      ? [{ label: t("language"), value: paper.language }]
      : []),
    { label: t("added"), value: compactDate(paper.createdAt) },
    { label: t("updated"), value: compactDate(paper.updatedAt) },
  ].flatMap((row) => (row.value ? [{ label: row.label, value: row.value }] : []));

  return (
    <div className="min-w-0 space-y-4">
      <Link
        href={backTo}
        className="inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" /> {t("backToLibrary")}
      </Link>

      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>{t(`kind_${paper.kind}`)}</span>
          <span aria-hidden>·</span>
          <span className="tabular-nums">{paper.year}</span>
          {paper.venue && (
            <>
              <span aria-hidden>·</span>
              <span className="min-w-0">{venueLine(paper.venue)}</span>
            </>
          )}
          {!paper.venue && snapshotUrl && snapshotDomain && (
            <>
              <span aria-hidden>·</span>
              <a
                href={snapshotUrl}
                target="_blank"
                rel="noreferrer"
                title={snapshotUrl}
                className="inline-flex min-w-0 items-center gap-1 underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground"
              >
                <Globe className="size-3 shrink-0" />
                <span className="truncate">{snapshotDomain}</span>
                <ExternalLink className="size-3 shrink-0" />
              </a>
            </>
          )}
        </div>
        <h2 className="text-balance font-serif text-2xl font-semibold leading-snug sm:text-3xl">
          {paper.title}
        </h2>
        {authors && <p className="text-sm text-muted-foreground">{authors}</p>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="flex flex-wrap items-center gap-1.5">
            <GradeBadges paper={paper} />
            <OwnershipBadge ownership={paper.state.ownership} />
          </span>
          <PaperHeaderActions paper={paper} hasFile={hasFile} />
        </div>
      </header>

      <PaperActions
        paper={paper}
        hasFile={hasFile}
        collections={collections}
        projects={projects}
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">
          {/*
            主栏与右栏同一套语法（`LibraryRail` + `RailSection`）：一张卡 + 发丝分隔的小节。
            2026-12-07 用户报「左半边也得改，尤其是『文件』圆角矩形里再套一个圆角矩形」：
            卡内不再有任何带边框 / 底色的内层盒子 —— 文件行、网页快照都是无框行（多行时用
            发丝线分开），批注改成「左侧色条 + 文字」的引文块，「主文件」只在多文件时标。
          */}
          <LibraryRail>
            <RailSection title={t("abstract")}>
              {paper.abstract ? (
                <p
                  data-longform
                  className="max-w-[72ch] whitespace-pre-line font-serif text-base leading-relaxed text-foreground/90"
                >
                  {paper.abstract}
                </p>
              ) : (
                <p className="text-xs leading-5 text-muted-foreground">{t("noAbstract")}</p>
              )}
            </RailSection>

            <RailSection
              title={t("files")}
              count={files.length + snapshots.length}
              actions={isWeb ? <SnapshotUpload paperId={paper.id} /> : undefined}
            >
              {!hasFile ? (
                <div className="space-y-1 text-xs leading-5 text-muted-foreground">
                  <p>{isWeb ? t("webNoSnapshot") : t("noFiles")}</p>
                  {isWeb && <p className="text-muted-foreground/70">{t("webSaveHint")}</p>}
                </div>
              ) : (
                <div className="space-y-3">
                  {files.length > 0 && (
                    <ul className="divide-y">
                      {files.map((file) => (
                        <li
                          key={file.id}
                          className="flex flex-wrap items-center gap-x-2 gap-y-1.5 py-2 text-xs leading-5 first:pt-0 last:pb-0"
                        >
                          <FileText
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                          <span className="min-w-0 break-all font-medium">
                            {file.originalFilename ?? `${file.id}.pdf`}
                          </span>
                          <span className="text-muted-foreground tabular-nums">
                            {bytesLabel(file.byteSize)}
                            {file.pageCount ? ` · ${t("pagesCount", { count: file.pageCount })}` : ""}
                            {` · ${t(`textStatus_${file.textStatus}`)}`}
                          </span>
                          {/* 只有一个文件时「主文件」是废话；多文件时才需要标出读的是哪个 */}
                          {files.length > 1 && file.isPrimary && (
                            <span className="rounded bg-muted/60 px-1 text-muted-foreground">
                              {t("primary")}
                            </span>
                          )}
                          {file.isPrimary && paper.state.progressPage ? (
                            <span
                              className="tabular-nums text-muted-foreground"
                              title={
                                file.pageCount
                                  ? t("readProgressOf", {
                                      page: Math.min(paper.state.progressPage, file.pageCount),
                                      total: file.pageCount,
                                      percent: Math.round(
                                        (Math.min(paper.state.progressPage, file.pageCount) /
                                          file.pageCount) *
                                          100,
                                      ),
                                    })
                                  : t("readProgress", { page: paper.state.progressPage })
                              }
                            >
                              {file.pageCount
                                ? t("progressPages", {
                                    page: Math.min(paper.state.progressPage, file.pageCount),
                                    total: file.pageCount,
                                  })
                                : t("progressPageOnly", { page: paper.state.progressPage })}
                            </span>
                          ) : null}
                          <span className="ml-auto flex items-center gap-1.5">
                            <Link
                              href={readHref}
                              data-slot="button"
                              className={buttonVariants({ variant: "outline", size: "xs" })}
                            >
                              {t("read")}
                            </Link>
                            <a
                              href={`/api/library/files/${file.id}/content`}
                              target="_blank"
                              rel="noreferrer"
                              data-slot="button"
                              className={buttonVariants({ variant: "ghost", size: "xs" })}
                            >
                              {t("openPdf")} <ExternalLink data-icon="inline-end" />
                            </a>
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {primarySnapshot && (
                    <div className="space-y-2">
                      {files.length > 0 && (
                        <p className="text-xs font-medium leading-5 text-muted-foreground">
                          {t("webSnapshots")}
                        </p>
                      )}
                      <div>
                        <p className="line-clamp-2 text-sm font-medium">
                          {primarySnapshot.title ?? snapshotDomain ?? paper.title}
                        </p>
                        {snapshotUrl && (
                          <a
                            href={snapshotUrl}
                            target="_blank"
                            rel="noreferrer"
                            title={snapshotUrl}
                            className="mt-0.5 block truncate text-xs text-muted-foreground underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground"
                          >
                            {snapshotUrl}
                          </a>
                        )}
                        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted-foreground">
                          <span className="tabular-nums">
                            {t("webFetchedAt", {
                              date: compactDate(
                                primarySnapshot.fetchedAt ?? primarySnapshot.createdAt,
                              ),
                            })}
                          </span>
                          <span aria-hidden>·</span>
                          <span className="tabular-nums">
                            {t("webChars", { count: primarySnapshot.charCount })}
                          </span>
                          <span aria-hidden>·</span>
                          <span>{t(`snapshotText_${primarySnapshot.textStatus}`)}</span>
                          {snapshots.length > 1 && (
                            <span className="rounded bg-muted/60 px-1">{t("webPrimary")}</span>
                          )}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <Link
                            href={readHref}
                            data-slot="button"
                            className={buttonVariants({ variant: "outline", size: "xs" })}
                          >
                            <BookOpen data-icon="inline-start" /> {t("read")}
                          </Link>
                          <a
                            href={`/api/library/snapshots/${primarySnapshot.id}/content`}
                            download
                            data-slot="button"
                            className={buttonVariants({ variant: "ghost", size: "xs" })}
                          >
                            <Download data-icon="inline-start" /> {t("downloadHtml")}
                          </a>
                        </div>
                      </div>
                      {olderSnapshots.length > 0 && (
                        <div>
                          <p className="text-xs leading-5 text-muted-foreground">
                            {t("webVersions", { count: olderSnapshots.length })}
                          </p>
                          <ul className="divide-y">
                            {olderSnapshots.map((snapshot) => (
                              <li
                                key={snapshot.id}
                                className="flex flex-wrap items-center gap-2 py-1.5 text-xs leading-5"
                              >
                                <span className="tabular-nums text-muted-foreground">
                                  {compactDate(snapshot.fetchedAt ?? snapshot.createdAt)}
                                </span>
                                <span className="tabular-nums text-muted-foreground">
                                  {t("webChars", { count: snapshot.charCount })}
                                </span>
                                <span className="text-muted-foreground">
                                  {t(`snapshotText_${snapshot.textStatus}`)}
                                </span>
                                <a
                                  href={`/api/library/snapshots/${snapshot.id}/content`}
                                  download
                                  className="ml-auto underline decoration-border underline-offset-4 transition-colors hover:text-foreground"
                                >
                                  {t("downloadHtml")}
                                </a>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </RailSection>

            <RailSection title={t("annotations")} count={annotations.length}>
              {annotations.length === 0 ? (
                <p className="text-xs leading-5 text-muted-foreground">{t("noAnnotations")}</p>
              ) : (
                <div className="space-y-3">
                  {annotationGroups.map(([page, items]) => (
                    <div key={page} className="space-y-2">
                      <p className="text-xs font-medium leading-5 tabular-nums text-muted-foreground">
                        {t("pageLabel", { page })}
                      </p>
                      {items.map((annotation) => (
                        <blockquote
                          key={annotation.id}
                          className={cn(
                            "border-l-2 pl-3",
                            annotationBar[annotation.color] ?? annotationBar.yellow,
                          )}
                        >
                          <p className="text-sm leading-relaxed">{annotation.quote}</p>
                          {annotation.comment && (
                            <p className="mt-1 text-xs leading-5 text-muted-foreground">
                              {annotation.comment}
                            </p>
                          )}
                        </blockquote>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </RailSection>

            <RailSection title={t("citationsTitle")}>
              {citationsEmpty ? (
                <p className="text-xs leading-5 text-muted-foreground">{t("noCitations")}</p>
              ) : (
                <div className="space-y-4">
                  <div>
                    <div className="mb-1.5 flex items-center gap-2">
                      <h4 className="text-xs font-medium text-muted-foreground">
                        {t("references")}
                      </h4>
                      <span className="text-xs tabular-nums text-muted-foreground/70">
                        {references.items.length}
                      </span>
                    </div>
                    {references.items.length === 0 ? (
                      <p className="text-xs leading-5 text-muted-foreground">
                        {t("noReferences")}
                      </p>
                    ) : (
                      <CitationList items={references.items} />
                    )}
                  </div>
                  <div>
                    <div className="mb-1.5 flex flex-wrap items-center gap-2">
                      <h4 className="text-xs font-medium text-muted-foreground">
                        {t("citations")}
                      </h4>
                      <span className="text-xs tabular-nums text-muted-foreground/70">
                        {citations.items.length}
                      </span>
                      {/* 引用图谱常常是空的（未同步），但后端若给了被引数就一定要写出来 */}
                      {citedBy > 0 && (
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {t("citedByCount", { count: citedBy })}
                        </span>
                      )}
                    </div>
                    {citations.items.length === 0 ? (
                      <p className="text-xs leading-5 text-muted-foreground">{t("noCitations")}</p>
                    ) : (
                      <CitationList items={citations.items} />
                    )}
                  </div>
                </div>
              )}
            </RailSection>
          </LibraryRail>
        </div>

        {/*
          右栏 = 查证区：一张卡 + 发丝分隔的小节（`LibraryRail` / `RailSection`）。
          2026-12-07 重做前这里是六张带灰头的 `LibraryPanel`，其中「集合」「项目」各只装
          一个灰字；现在合成一节「归类」，标签 / 集合 / 项目都是行内 chip。
        */}
        <aside className="min-w-0 lg:sticky lg:top-20 lg:max-h-[calc(100svh-6rem)] lg:self-start lg:overflow-y-auto">
          <LibraryRail>
            <RailSection title={t("metadata")}>
              <MetaList rows={metaRows} />
            </RailSection>

            {(ccf || cas) && (
              <RailSection title={t("gradeDetails")}>
                <MetaList
                  labelWidth="3.5rem"
                  rows={[
                    ...(ccf
                      ? [
                          {
                            label: t("ccf"),
                            value: (
                              <span className="flex flex-col gap-1">
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <CcfBadge level={ccf.level} fallback={ccf.fallback} />
                                  <span className="min-w-0 break-words">{ccf.field}</span>
                                </span>
                                <span className="text-muted-foreground">
                                  {t("datasetVersion")}
                                  {": "}
                                  <span className="tabular-nums">{ccf.datasetVersion}</span>
                                  {ccf.fallback && ` · ${t("gradeFallback")}`}
                                </span>
                              </span>
                            ),
                          },
                        ]
                      : []),
                    ...(cas
                      ? [
                          {
                            label: t("casMajor"),
                            value: (
                              <span className="flex flex-col gap-1">
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <CasBadge
                                    level={cas.level}
                                    isTop={cas.isTop}
                                    fallback={cas.fallback}
                                  />
                                  <span className="min-w-0 break-words">
                                    {localized(cas.majorField, cas.majorFieldEn)}
                                  </span>
                                </span>
                                <span className="text-muted-foreground">
                                  {t("datasetVersion")}
                                  {": "}
                                  <span className="tabular-nums">{cas.datasetVersion}</span>
                                  {cas.fallback && ` · ${t("gradeFallback")}`}
                                </span>
                              </span>
                            ),
                          },
                        ]
                      : []),
                    ...(casMinorFields.length > 0
                      ? [
                          {
                            label: t("casMinor"),
                            value: (
                              <ul className="space-y-1">
                                {casMinorFields.map((field) => (
                                  <li
                                    key={field.fieldName}
                                    className="flex flex-wrap items-baseline gap-x-1.5"
                                  >
                                    <span className="min-w-0 break-words">
                                      {localized(field.fieldName, field.fieldNameEn)}
                                    </span>
                                    <span aria-hidden className="text-muted-foreground">
                                      ·
                                    </span>
                                    <span
                                      className={cn("font-medium", casZoneTextClass(field.level))}
                                    >
                                      {t("casZoneBadge", { zone: field.level })}
                                    </span>
                                    {field.rank != null && field.total != null && (
                                      <span className="tabular-nums text-muted-foreground">
                                        {field.rank}/{field.total}
                                      </span>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            ),
                          },
                        ]
                      : []),
                  ]}
                />
              </RailSection>
            )}

            <RailSection title={t("tags")}>
              <PaperTags paperId={paper.id} tags={paper.tags} />
            </RailSection>

            {/* 集合与项目是同一件事的两半（这篇论文放在哪），合成一节省掉一张空卡 */}
            <RailSection title={t("filing")}>
              <MetaList
                labelWidth="2.5rem"
                rows={[
                  {
                    label: t("collections"),
                    value: (
                      <PaperCollections
                        paperId={paper.id}
                        collectionIds={paper.collections}
                        names={Object.fromEntries(collectionNames)}
                      />
                    ),
                  },
                  {
                    label: t("projects"),
                    value: <PaperProjects paperId={paper.id} memberships={projectMemberships} />,
                  },
                ]}
              />
            </RailSection>

            <RailSection title={t("identifiers")}>
              {paper.identifiers.length === 0 && !webUrl ? (
                <p className="text-muted-foreground">{t("noIdentifiers")}</p>
              ) : (
                <MetaList
                  labelWidth="3rem"
                  rows={[
                    ...paper.identifiers.map((identifier) => {
                      const href = identifierHref(identifier.scheme, identifier.value);
                      return {
                        label: <span className="uppercase">{identifier.scheme}</span>,
                        value: (
                          // 行内流而不是 flex：主标识符标记跟着值走，放不下时整块折行，
                          // 不会像 flex 子项那样被单独甩到下一行
                          <span>
                            {href ? (
                              <a
                                href={href}
                                target="_blank"
                                rel="noreferrer"
                                className="break-all font-mono underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground"
                              >
                                {identifier.value}
                              </a>
                            ) : (
                              <span className="break-all font-mono">{identifier.value}</span>
                            )}
                            {identifier.isPrimary && (
                              <span
                                title={t("primaryIdentifier")}
                                className="ml-1.5 inline-block whitespace-nowrap rounded bg-muted/60 px-1 align-baseline text-muted-foreground"
                              >
                                {t("primaryShort")}
                              </span>
                            )}
                          </span>
                        ),
                      };
                    }),
                    ...(webUrl
                      ? [
                          {
                            label: t("sourceLink"),
                            value: (
                              <a
                                href={webUrl}
                                target="_blank"
                                rel="noreferrer"
                                title={webUrl}
                                className="break-all underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground"
                              >
                                {domainOf(webUrl) ?? webUrl}
                              </a>
                            ),
                          },
                        ]
                      : []),
                  ]}
                />
              )}
            </RailSection>
          </LibraryRail>
        </aside>
      </div>
    </div>
  );
}
