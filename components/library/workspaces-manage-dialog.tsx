"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ChevronRight, FlaskConical, Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InlineCreateForm } from "@/components/library/inline-create-form";
import { LibraryEmpty } from "@/components/library/primitives";
import { ManageDialog } from "@/components/library/manage-dialog";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import type { ResearchWorkspace } from "@/lib/library/types";

/**
 * 管理调研工作区（弹窗）：新建一行内联表单 + 整行可点的工作区列表。
 * 2026-12-07 由独立页面改成弹窗（列表短、动作少，不该占一整页）。
 */
export function WorkspacesManageDialog({
  open,
  onOpenChange,
  workspaces,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaces: ResearchWorkspace[];
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const close = () => {
    setCreating(false);
    setName("");
    setDescription("");
    setError(null);
  };

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await libraryApi("/workspaces", {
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

  return (
    <ManageDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        onOpenChange(next);
      }}
      title={t("manageWorkspaces")}
      description={t("workspacesHint")}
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
            placeholder={t("workspaceName")}
            aria-label={t("workspaceName")}
            className="min-w-[12rem] flex-1"
          />
          <Input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder={t("workspaceDescription")}
            aria-label={t("workspaceDescription")}
            className="min-w-[12rem] flex-1"
          />
        </InlineCreateForm>
      ) : (
        <div className="mb-2 flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" /> {t("newWorkspace")}
          </Button>
        </div>
      )}

      {workspaces.length === 0 ? (
        <LibraryEmpty
          icon={<FlaskConical />}
          title={t("noWorkspaces")}
          description={t("noWorkspacesHint")}
          className="border-0 py-6"
        />
      ) : (
        <ul className="divide-y">
          {workspaces.map((workspace) => (
            <li key={workspace.id}>
              <Link
                href={`/library/workspaces/${workspace.id}`}
                title={workspace.name}
                onClick={() => onOpenChange(false)}
                className="group flex items-center gap-3 py-2.5 text-sm transition-colors hover:bg-muted/40"
              >
                <span className="min-w-0 line-clamp-2 break-words font-medium group-hover:underline group-hover:underline-offset-2">
                  {workspace.name}
                </span>
                <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
                  {t("workspacePendingShort", { count: workspace.pendingCount })} ·{" "}
                  {t("workspaceTotalShort", { count: workspace.paperCount })}
                </span>
                <ChevronRight
                  className="size-4 shrink-0 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                  aria-hidden
                />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </ManageDialog>
  );
}
