"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { RailChip } from "@/components/library/rail-chip";
import { toast } from "@/components/ui/toast";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";

/**
 * 论文详情右侧的「集合」成员列表（可移除）。
 *
 * 之前这里只是只读 chip：能加入（操作条的「加入集合」），却没有任何入口把论文
 * 移出集合——只能整篇重导。移除走 `DELETE /papers/{id}/collections`
 * （body `{collectionIds}`），先乐观移除，失败回滚并 toast。
 */
export function PaperCollections({
  paperId,
  collectionIds,
  names,
}: {
  paperId: string;
  collectionIds: string[];
  names: Record<string, string>;
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const [ids, setIds] = useState(collectionIds);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setIds(collectionIds);
  }, [collectionIds]);

  const remove = async (id: string) => {
    if (busy) return;
    const previous = ids;
    setIds((current) => current.filter((item) => item !== id));
    setBusy(id);
    try {
      await libraryApi(`/papers/${paperId}/collections`, {
        method: "DELETE",
        body: JSON.stringify({ collectionIds: [id] }),
      });
      toast.add({ title: t("collectionRemoved"), type: "success" });
      router.refresh();
    } catch (caught) {
      setIds(previous);
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  if (ids.length === 0) {
    return <p className="text-muted-foreground">{t("uncollected")}</p>;
  }

  return (
    <div className="flex flex-wrap gap-1">
      {ids.map((id) => {
        const name = names[id] ?? id.slice(0, 8);
        return (
          <RailChip
            key={id}
            href={`/library?collection=${id}`}
            title={name}
            busy={busy === id}
            disabled={busy !== null}
            removeLabel={t("removeFromCollection", { name })}
            onRemove={() => void remove(id)}
          >
            {name}
          </RailChip>
        );
      })}
    </div>
  );
}
