import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { CloudOff } from "lucide-react";

import { CollectionsPanel } from "@/components/library/collections-panel";
import { LibraryError, LibraryPageHeader } from "@/components/library/primitives";
import { RetryButton } from "@/components/library/retry-button";
import { errorDetail } from "@/lib/library/errors";
import { getCollectionTree } from "@/lib/library/server";
import type { CollectionNode } from "@/lib/library/types";

export const dynamic = "force-dynamic";

/** 标签页标题（与文献库其它子页一致，勿依赖首页默认标题） */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  return { title: t("collections") };
}

export default async function CollectionsPage() {
  const t = await getTranslations("library");
  let tree: CollectionNode[] = [];
  let caught: unknown = null;
  try {
    tree = await getCollectionTree();
  } catch (error) {
    caught = error;
  }
  return (
    <div className="min-w-0">
      <LibraryPageHeader title={t("manageCollections")} description={t("collectionsHint")} />
      {/* 后端不可用时不渲染「暂无集合」：那会让「连不上」看起来像「集合是空的」。 */}
      {caught ? (
        <LibraryError
          icon={<CloudOff />}
          title={t("backendError")}
          description={t("backendErrorHint")}
          detail={errorDetail(caught)}
          action={<RetryButton />}
        />
      ) : (
        <CollectionsPanel tree={tree} />
      )}
    </div>
  );
}
