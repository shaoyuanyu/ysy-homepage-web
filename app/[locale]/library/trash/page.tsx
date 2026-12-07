import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { CloudOff } from "lucide-react";

import { TrashPanel } from "@/components/library/trash-panel";
import { LibraryError, LibraryPageHeader } from "@/components/library/primitives";
import { RetryButton } from "@/components/library/retry-button";
import { errorDetail } from "@/lib/library/errors";
import { listTrash } from "@/lib/library/server";
import type { PaperPage } from "@/lib/library/types";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  return { title: t("trash") };
}

export default async function TrashPage() {
  const t = await getTranslations("library");
  let page: PaperPage = { items: [], nextCursor: null, hasMore: false };
  let caught: unknown = null;
  try {
    page = await listTrash();
  } catch (error) {
    caught = error;
  }
  return (
    <div className="min-w-0">
      <LibraryPageHeader title={t("trash")} description={t("trashHint")} />
      {caught ? (
        <LibraryError
          icon={<CloudOff />}
          title={t("backendError")}
          description={t("backendErrorHint")}
          detail={errorDetail(caught)}
          action={<RetryButton />}
        />
      ) : (
        <TrashPanel papers={page.items} />
      )}
    </div>
  );
}
