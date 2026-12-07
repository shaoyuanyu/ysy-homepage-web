"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Folder, Pencil, Plus, Target } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DeleteDialog } from "@/components/library/delete-dialog";
import { ProjectCollectionsDialog } from "@/components/library/project-collections-dialog";
import { ProjectEditDialog } from "@/components/library/project-edit-dialog";
import { InlineCreateForm } from "@/components/library/inline-create-form";
import { LibraryEmpty } from "@/components/library/primitives";
import { ManageDialog } from "@/components/library/manage-dialog";
import { useLibraryOrganize } from "@/components/library/library-organize-context";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import { flattenCollections } from "@/lib/library/projects";
import type { Project } from "@/lib/library/types";

/**
 * 管理项目（弹窗）：新建一行内联表单 + 项目列表（关联集合 / 编辑 / 删除）。
 * 2026-12-07 由独立页面改成弹窗；「项目集合」「编辑」是叠在它上面的子弹窗。
 */
export function ProjectsManageDialog({
  open,
  onOpenChange,
  projects,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const { collections } = useLibraryOrganize();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Project | null>(null);
  const [managing, setManaging] = useState<Project | null>(null);
  const [creating, setCreating] = useState(false);

  const close = () => {
    setCreating(false);
    setName("");
    setDescription("");
    setError(null);
  };

  const collectionNames = useMemo(
    () => new Map(flattenCollections(collections).map((item) => [item.id, item.name])),
    [collections],
  );

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await libraryApi("/projects", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
        }),
      });
      close();
      router.refresh();
    } catch (caught) {
      setError(errorText(caught, t));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    // 错误交给 DeleteDialog 显示并保持弹窗打开；不要在这里吞掉，
    // 否则删除失败时弹窗会「成功关闭」，看起来像删掉了
    await libraryApi(`/projects/${id}`, { method: "DELETE" });
    router.refresh();
  };

  return (
    <ManageDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        onOpenChange(next);
      }}
      title={t("manageProjects")}
      description={t("projectsHint")}
    >
      {creating ? (
        <InlineCreateForm
          onSubmit={() => void create()}
          onCancel={close}
          submitLabel={t("create")}
          cancelLabel={t("cancel")}
          busy={busy}
          disabled={!name.trim()}
          error={error}
        >
          <Input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t("projectName")}
            aria-label={t("projectName")}
            className="min-w-[12rem] flex-1"
          />
          <Textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder={t("projectDescription")}
            aria-label={t("projectDescription")}
            rows={1}
            className="min-h-8 min-w-[12rem] flex-1 py-1"
          />
        </InlineCreateForm>
      ) : (
        <div className="mb-2 flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" /> {t("newProject")}
          </Button>
        </div>
      )}

      {projects.length === 0 ? (
        <LibraryEmpty
          icon={<Target />}
          title={t("noProjects")}
          description={t("noProjectsHint")}
          className="border-0 py-6"
        />
      ) : (
        <div className="divide-y text-sm">
          {projects.map((project) => {
            const linked = project.collectionIds
              .map((id) => collectionNames.get(id) ?? id.slice(0, 8))
              .filter(Boolean);
            return (
              <div key={project.id} className="flex flex-wrap items-start gap-2 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Link
                      href={`/library?project=${project.id}`}
                      title={project.name}
                      onClick={() => onOpenChange(false)}
                      className="min-w-0 line-clamp-2 break-words font-medium hover:underline hover:underline-offset-2"
                    >
                      {project.name}
                    </Link>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {t("countPapers", { count: project.paperCount })}
                    </span>
                  </div>
                  {project.description && (
                    <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground/80">
                      {project.description}
                    </p>
                  )}
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    {linked.length > 0 ? (
                      linked.map((collectionName) => (
                        <span key={collectionName} className="inline-flex items-center gap-1">
                          <Folder className="size-3" aria-hidden />
                          {collectionName}
                        </span>
                      ))
                    ) : (
                      <span className="text-muted-foreground/60">{t("projectNoCollections")}</span>
                    )}
                  </div>
                </div>
                {/* 行内控件统一 h-7（size="sm" / "icon-sm"），与视图/集合行的动作同高 */}
                <span className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setManaging(project)}
                    className="font-normal text-muted-foreground"
                  >
                    <Folder data-icon="inline-start" /> {t("projectCollections")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("editProject")}
                    title={t("editProject")}
                    onClick={() => setEditing(project)}
                  >
                    <Pencil aria-hidden />
                  </Button>
                  <DeleteDialog
                    label={project.name}
                    description={t("deleteProjectHint")}
                    onDelete={() => remove(project.id)}
                  />
                </span>
              </div>
            );
          })}
        </div>
      )}

      {editing && (
        <ProjectEditDialog
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
          project={editing}
        />
      )}
      {managing && (
        <ProjectCollectionsDialog
          open
          onOpenChange={(open) => {
            if (!open) setManaging(null);
          }}
          project={managing}
          collections={collections}
        />
      )}
    </ManageDialog>
  );
}
