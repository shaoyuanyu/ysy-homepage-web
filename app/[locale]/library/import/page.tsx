import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { CloudOff, History } from "lucide-react";

import { ImportForm } from "@/components/library/import-form";
import { LibraryError, LibraryPageHeader, LibraryPanel } from "@/components/library/primitives";
import { RetryButton } from "@/components/library/retry-button";
import { getCollectionTree, listImports, listWorkspaces } from "@/lib/library/server";
import { compactDate } from "@/lib/library/format";
import { errorDetail } from "@/lib/library/errors";
import type { CollectionNode, ImportJob, ResearchWorkspace } from "@/lib/library/types";

export const dynamic = "force-dynamic";

/** 标签页标题（与文献库其它子页一致，勿依赖首页默认标题） */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  return { title: t("importTitle") };
}

export default async function ImportPage() {
  const t = await getTranslations("library");
  let imports: ImportJob[] = [];
  let caught: unknown = null;
  try {
    imports = (await listImports(10)).items;
  } catch (error) {
    caught = error;
  }
  const [collections, workspaces] = await Promise.all([
    getCollectionTree().catch(() => [] as CollectionNode[]),
    listWorkspaces().catch(() => [] as ResearchWorkspace[]),
  ]);
  return (
    <div className="min-w-0 space-y-4">
      <LibraryPageHeader title={t("importTitle")} description={t("importHint")} />
      <ImportForm collections={collections} workspaces={workspaces} />
      <LibraryPanel
        title={
          <span className="flex items-center gap-2">
            <History className="size-4" aria-hidden /> {t("recentImports")}
          </span>
        }
        count={caught ? undefined : imports.length}
      >
        {caught ? (
          <LibraryError
            icon={<CloudOff />}
            title={t("backendError")}
            description={t("backendErrorHint")}
            detail={errorDetail(caught)}
            action={<RetryButton />}
            className="border-0 py-6"
          />
        ) : imports.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("noImports")}</p>
        ) : (
          <div className="divide-y text-xs">
            {imports.map((job) => (
              <div
                key={job.id}
                className="flex flex-wrap items-center gap-2 py-2.5 transition-colors hover:bg-accent/20"
              >
                <span className="rounded bg-muted px-1.5 py-0.5">
                  {t.has(`importKind_${job.kind}`) ? t(`importKind_${job.kind}`) : job.kind}
                </span>
                <span
                  className={
                    job.status === "succeeded"
                      ? "rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300"
                      : job.status === "failed"
                        ? "rounded bg-destructive/10 px-1.5 py-0.5 text-destructive"
                        : "rounded bg-muted px-1.5 py-0.5 text-muted-foreground"
                  }
                >
                  {t.has(`importStatus_${job.status}`) ? t(`importStatus_${job.status}`) : job.status}
                </span>
                <span className="min-w-0 flex-1 truncate tabular-nums text-muted-foreground">
                  {t("importStats", {
                    created: job.stats.created ?? 0,
                    duplicate: job.stats.duplicate ?? 0,
                    failed: job.stats.failed ?? 0,
                  })}
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {compactDate(job.createdAt)}
                </span>
              </div>
            ))}
          </div>
        )}
      </LibraryPanel>
    </div>
  );
}
