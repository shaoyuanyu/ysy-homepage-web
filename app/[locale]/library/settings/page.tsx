import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { CloudOff } from "lucide-react";

import { SettingsPanel } from "@/components/library/settings-panel";
import { LibraryError, LibraryPageHeader } from "@/components/library/primitives";
import { RetryButton } from "@/components/library/retry-button";
import { errorDetail } from "@/lib/library/errors";
import {
  getCollectionTree,
  getMeta,
  listExportTokens,
  listProjects,
  listTokens,
} from "@/lib/library/server";
import type {
  CollectionNode,
  ExportToken,
  Meta,
  Project,
  Token,
} from "@/lib/library/types";

export const dynamic = "force-dynamic";

/** 标签页标题（与文献库其它子页一致，勿依赖首页默认标题） */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  return { title: t("settingsTitle") };
}

export default async function SettingsPage() {
  const t = await getTranslations("library");
  // 服务状态是这一页的主数据：它拿不到就说明后端不可达，整页给错误态，
  // 而不是渲染一张「版本 — / 暂无令牌」的空设置页。
  let meta: Meta | null = null;
  let caught: unknown = null;
  try {
    meta = await getMeta();
  } catch (error) {
    caught = error;
  }
  const [tokens, exports, collections, projects] = await Promise.all([
    listTokens().catch(() => [] as Token[]),
    listExportTokens().catch(() => [] as ExportToken[]),
    getCollectionTree().catch(() => [] as CollectionNode[]),
    listProjects().catch(() => [] as Project[]),
  ]);
  return (
    <div className="min-w-0">
      <LibraryPageHeader title={t("settingsTitle")} description={t("settingsHint")} />
      {caught || !meta ? (
        <LibraryError
          icon={<CloudOff />}
          title={t("backendError")}
          description={t("backendErrorHint")}
          detail={errorDetail(caught)}
          action={<RetryButton />}
        />
      ) : (
        <SettingsPanel
          meta={meta}
          tokens={tokens}
          exports={exports}
          collections={collections}
          projects={projects}
        />
      )}
    </div>
  );
}
