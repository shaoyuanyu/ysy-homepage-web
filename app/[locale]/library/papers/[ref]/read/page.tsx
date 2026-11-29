import { getTranslations } from "next-intl/server";
import { BookOpen, Globe } from "lucide-react";

import { PdfReader } from "@/components/library/pdf-reader";
import { WebSnapshotReader } from "@/components/library/web-snapshot-reader";
import { Link } from "@/lib/i18n/navigation";
import {
  PaperdbError,
  getPaper,
  getPaperFiles,
  getPaperSnapshots,
} from "@/lib/library/server";
import type { PaperDetail, PdfFile, WebSnapshot } from "@/lib/library/types";

export const dynamic = "force-dynamic";

export default async function ReadPage({ params }: { params: Promise<{ ref: string }> }) {
  const { ref } = await params;
  const t = await getTranslations("library");
  let paper: PaperDetail;
  try {
    paper = await getPaper(ref);
  } catch (caught) {
    return (
      <div className="rounded-xl border p-6 text-sm">
        <p className="font-medium">{t("paperNotFound")}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          {caught instanceof PaperdbError ? caught.message : t("backendError")}
        </p>
        <Link href="/library" className="mt-4 inline-block text-xs underline">{t("backToLibrary")}</Link>
      </div>
    );
  }

  // 两种附件都是「读」的来源；各自失败不拖垮另一个（网页条目通常没有 PDF）
  const [files, snapshots] = await Promise.all([
    getPaperFiles(paper.id).catch(() => [] as PdfFile[]),
    getPaperSnapshots(paper.id).catch(() => [] as WebSnapshot[]),
  ]);

  // PDF 优先：同一条目既传了 PDF 又有网页快照时，仍走 PDF 阅读器
  const file = files.find((item) => item.isPrimary) ?? files[0];
  if (file) return <PdfReader paper={paper} file={file} />;
  if (snapshots.length > 0) return <WebSnapshotReader paper={paper} snapshots={snapshots} />;
  if (paper.kind === "web") {
    return (
      <div className="rounded-xl border border-dashed p-10 text-center">
        <Globe className="mx-auto mb-3 size-8 text-muted-foreground/40" />
        <p className="text-sm font-medium">{t("webNoSnapshot")}</p>
        <p className="mt-1 text-xs text-muted-foreground">{t("webSaveHint")}</p>
        <Link href={`/library/papers/${paper.id}`} className="mt-4 inline-block text-xs underline">
          {t("backToPaper")}
        </Link>
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-dashed p-10 text-center">
      <BookOpen className="mx-auto mb-3 size-8 text-muted-foreground/40" />
      <p className="text-sm font-medium">{t("noFiles")}</p>
      <p className="mt-1 text-xs text-muted-foreground">{t("readerUploadHint")}</p>
      <Link href={`/library/papers/${paper.id}`} className="mt-4 inline-block text-xs underline">
        {t("backToPaper")}
      </Link>
    </div>
  );
}
