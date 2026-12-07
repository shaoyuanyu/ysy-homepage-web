"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ArrowLeft, RotateCcw, Trash2 } from "lucide-react";

import { Button, buttonVariants } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { LibraryEmpty, LibraryPanel } from "@/components/library/primitives";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import { venueLine } from "@/lib/library/format";
import type { PaperSummary } from "@/lib/library/types";

/** 回收站：软删除的论文在这里恢复（POST /papers/{ref}/restore）。 */
export function TrashPanel({ papers }: { papers: PaperSummary[] }) {
  const t = useTranslations("library");
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);

  const restore = async (paper: PaperSummary) => {
    setBusy(paper.id);
    try {
      await libraryApi(`/papers/${paper.id}/restore`, { method: "POST" });
      toast.add({ title: t("paperRestored"), type: "success" });
      router.refresh();
    } catch (caught) {
      // 恢复失败必须让用户知道：静默失败会让人以为论文已经回到文献库
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  if (papers.length === 0) {
    return (
      <LibraryEmpty
        icon={<Trash2 />}
        title={t("trashEmpty")}
        description={t("trashEmptyHint")}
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

  return (
    <LibraryPanel bodyClassName="p-0">
      <ul className="divide-y">
        {papers.map((paper) => (
          <li key={paper.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2 text-sm font-medium">{paper.title}</p>
              <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                {paper.year}
                {paper.venue ? ` · ${venueLine(paper.venue)}` : ""}
                {paper.citekey ? ` · ${paper.citekey}` : ""}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onClick={() => void restore(paper)}
            >
              <RotateCcw
                data-icon="inline-start"
                className={busy === paper.id ? "animate-spin" : undefined}
              />
              {t("restore")}
            </Button>
          </li>
        ))}
      </ul>
    </LibraryPanel>
  );
}
