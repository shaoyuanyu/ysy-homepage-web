"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Link2 } from "lucide-react";

import { RailChip } from "@/components/library/rail-chip";
import { toast } from "@/components/ui/toast";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import type { ProjectMembership } from "@/lib/library/projects";

/**
 * 论文详情右侧的「项目」成员列表（可移除）。
 *
 * 项目归属有两条路径：`project_paper` 里单独置顶的论文，以及项目关联集合
 * （含子集合）带来的论文。这里把两者都显示出来，但只有前者能取消——
 * 后者要改集合关系，不能从论文这侧“移除”，否则删了置顶条目、chip 又回来了。
 */
export function PaperProjects({
  paperId,
  memberships,
}: {
  paperId: string;
  memberships: ProjectMembership[];
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const [items, setItems] = useState(memberships);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setItems(memberships);
  }, [memberships]);

  const remove = async (id: string) => {
    if (busy) return;
    const previous = items;
    setItems((current) => current.filter((item) => item.id !== id));
    setBusy(id);
    try {
      await libraryApi(`/projects/${id}/papers`, {
        method: "DELETE",
        body: JSON.stringify({ paperIds: [paperId] }),
      });
      toast.add({ title: t("projectRemoved"), type: "success" });
      router.refresh();
    } catch (caught) {
      setItems(previous);
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  if (items.length === 0) {
    return <p className="text-muted-foreground">{t("unprojected")}</p>;
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-1">
        {items.map((project) => {
          // 同时经集合归属时，取消置顶不会让它离开项目，所以不给移除按钮
          const removable = project.pinned && !project.viaCollection;
          return (
            <RailChip
              key={project.id}
              href={`/library?project=${project.id}`}
              title={project.name}
              busy={busy === project.id}
              disabled={busy !== null}
              removeLabel={removable ? t("removeFromProject", { name: project.name }) : undefined}
              onRemove={removable ? () => void remove(project.id) : undefined}
              trailing={
                removable ? undefined : (
                  <span
                    title={t("projectViaCollection")}
                    className="inline-flex shrink-0 items-center gap-0.5 px-1 text-muted-foreground/70"
                  >
                    <Link2 className="size-3" aria-hidden />
                    {t("organizeViaShort")}
                  </span>
                )
              }
            >
              {project.name}
            </RailChip>
          );
        })}
      </div>
      {items.some((project) => project.viaCollection) && (
        <p className="text-xs leading-5 text-muted-foreground/70">{t("organizeViaLocked")}</p>
      )}
    </div>
  );
}
