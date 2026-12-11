import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { BookOpen, CloudOff, FileQuestion, Globe } from "lucide-react";

import { PdfReader } from "@/components/library/pdf-reader";
import { LibraryEmpty, LibraryError } from "@/components/library/primitives";
import { RetryButton } from "@/components/library/retry-button";
import { WebSnapshotReader } from "@/components/library/web-snapshot-reader";
import { buttonVariants } from "@/components/ui/button";
import { errorDetail, errorStatus, errorText } from "@/lib/library/errors";
import { Link } from "@/lib/i18n/navigation";
import {
  PaperdbError,
  getPaper,
  getPaperFiles,
  getPaperSnapshots,
} from "@/lib/library/server";
import type { PaperDetail, PdfFile, WebSnapshot } from "@/lib/library/types";

export const dynamic = "force-dynamic";

/**
 * 附件列表：404（条目或文件已被删除）按「没有附件」的中性空态处理，
 * 其它失败必须如实上抛——`catch(() => [])` 会把「后端坏了」伪装成「这篇没有 PDF」。
 */
async function loadList<T>(
  load: () => Promise<T[]>,
): Promise<{ items: T[]; error: unknown }> {
  try {
    return { items: await load(), error: null };
  } catch (caught) {
    if (errorStatus(caught) === 404) return { items: [], error: null };
    return { items: [], error: caught };
  }
}

/**
 * 标签页标题用论文题名（与详情页同一口径），不是站点默认的「首页」。
 * 没有这层 metadata 时，阅读器会继承 locale layout 的 defaultTitle → tab 显示「首页」。
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; ref: string }>;
}): Promise<Metadata> {
  const { locale, ref } = await params;
  const t = await getTranslations({ locale, namespace: "library" });
  try {
    const paper = await getPaper(ref);
    return { title: paper.title };
  } catch (caught) {
    // 404 才是「论文不存在」；后端故障时退回中性标题，不要误报成文章被删了
    const notFound = caught instanceof PaperdbError && caught.status === 404;
    return { title: notFound ? t("paperNotFound") : t("paper") };
  }
}

function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link
      href={href}
      data-slot="button"
      className={buttonVariants({ variant: "outline", size: "sm" })}
    >
      {label}
    </Link>
  );
}

export default async function ReadPage({
  params,
  searchParams,
}: {
  params: Promise<{ ref: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { ref } = await params;
  const query = await searchParams;
  const t = await getTranslations("library");

  let paper: PaperDetail;
  try {
    paper = await getPaper(ref);
  } catch (caught) {
    // 404 不是「错误」，是内容不在了：中性空态；其余失败才是中性错误态 + 后端原文。
    if (caught instanceof PaperdbError && caught.status === 404) {
      return (
        <LibraryEmpty
          icon={<FileQuestion />}
          title={t("paperNotFound")}
          description={t("paperNotFoundHint")}
          action={<BackLink href="/library" label={t("backToLibrary")} />}
        />
      );
    }
    return (
      <LibraryError
        icon={<CloudOff />}
        title={t("paperLoadFailed")}
        description={errorText(caught, t)}
        detail={errorDetail(caught)}
        action={<RetryButton />}
      />
    );
  }

  // 两种附件都是「读」的来源；各自失败不拖垮另一个（网页条目通常没有 PDF）
  const [files, snapshots] = await Promise.all([
    loadList<PdfFile>(() => getPaperFiles(paper.id)),
    loadList<WebSnapshot>(() => getPaperSnapshots(paper.id)),
  ]);

  // `?from=` 沿用列表 → 详情的那条链：返回论文时把它带回去，详情页的返回才落回原列表。
  // 只接受站内 /library 路径，避免把 from 当成开放重定向。
  const rawFrom = Array.isArray(query.from) ? query.from[0] : query.from;
  const from = rawFrom && rawFrom.startsWith("/library") && !rawFrom.startsWith("//") ? rawFrom : null;
  const backHref = from
    ? `/library/papers/${paper.id}?from=${encodeURIComponent(from)}`
    : `/library/papers/${paper.id}`;

  // PDF 优先：同一条目既传了 PDF 又有网页快照时，仍走 PDF 阅读器
  const file = files.items.find((item) => item.isPrimary) ?? files.items[0];
  if (file) return <PdfReader paper={paper} file={file} backHref={backHref} />;
  if (snapshots.items.length > 0) {
    return <WebSnapshotReader paper={paper} snapshots={snapshots.items} backHref={backHref} />;
  }

  // 两个列表都没拿到东西：先区分「后端失败」与「确实没有附件」
  const failure = files.error ?? snapshots.error;
  if (failure) {
    return (
      <LibraryError
        icon={<CloudOff />}
        title={t("readerAttachmentsFailed")}
        description={errorText(failure, t)}
        detail={errorDetail(failure)}
        action={<RetryButton />}
      />
    );
  }

  if (paper.kind === "web") {
    return (
      <LibraryEmpty
        icon={<Globe />}
        title={t("webNoSnapshot")}
        description={t("webSaveHint")}
        action={<BackLink href={backHref} label={t("backToPaper")} />}
      />
    );
  }
  return (
    <LibraryEmpty
      icon={<BookOpen />}
      title={t("noFiles")}
      description={t("readerUploadHint")}
      action={<BackLink href={backHref} label={t("backToPaper")} />}
    />
  );
}
