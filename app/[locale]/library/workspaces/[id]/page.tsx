import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { ArrowLeft, CloudOff, FileQuestion } from "lucide-react";

import { WorkspaceDetail } from "@/components/library/workspace-detail";
import { LibraryEmpty, LibraryError } from "@/components/library/primitives";
import { RetryButton } from "@/components/library/retry-button";
import { buttonVariants } from "@/components/ui/button";
import { Link } from "@/lib/i18n/navigation";
import { errorDetail } from "@/lib/library/errors";
import { PaperdbError, getWorkspace, listPapers } from "@/lib/library/server";
import type { PaperSummary, ResearchWorkspaceDetail } from "@/lib/library/types";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}): Promise<Metadata> {
  const { locale, id } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  try {
    const workspace = await getWorkspace(id);
    return { title: workspace.name };
  } catch (caught) {
    const notFound = caught instanceof PaperdbError && caught.status === 404;
    return { title: notFound ? t("workspaceNotFound") : t("researchWorkspaces") };
  }
}

export default async function WorkspacePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const t = await getTranslations("library");
  let workspace: ResearchWorkspaceDetail;
  let papers: PaperSummary[] = [];
  try {
    // 工作区接口只带 title/year/citekey；列表页需要的作者、venue、标签、日期
    // 都来自 paperdb 的 paper summary。workspace 过滤会把 pending（staged）也算进来。
    const [detail, page] = await Promise.all([
      getWorkspace(id),
      listPapers({ workspace: id, includeStaged: true, limit: 100 }),
    ]);
    workspace = detail;
    papers = page.items;
  } catch (caught) {
    const notFound = caught instanceof PaperdbError && caught.status === 404;
    const back = (
      <Link
        href="/library?staged=1"
        data-slot="button"
        className={buttonVariants({ variant: "outline", size: "sm" })}
      >
        <ArrowLeft data-icon="inline-start" /> {t("backToWorkspaces")}
      </Link>
    );
    // 404 是中性空态（问号），其它失败才是错误态（云断开 + 后端原文小字）。
    if (notFound) {
      return (
        <LibraryEmpty
          icon={<FileQuestion />}
          title={t("workspaceNotFound")}
          description={t("workspaceNotFoundHint")}
          action={back}
        />
      );
    }
    return (
      <LibraryError
        icon={<CloudOff />}
        title={t("workspaceLoadFailed")}
        description={t("backendErrorHint")}
        detail={errorDetail(caught)}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            {back}
            <RetryButton />
          </div>
        }
      />
    );
  }

  return <WorkspaceDetail workspace={workspace} papers={papers} />;
}
