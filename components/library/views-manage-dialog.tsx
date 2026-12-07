"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { BookOpen, Loader2, Pencil, Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { DeleteDialog } from "@/components/library/delete-dialog";
import { ViewFilterEditor, type ViewFilter } from "@/components/library/view-filter-editor";
import { LibraryEmpty } from "@/components/library/primitives";
import { ManageDialog } from "@/components/library/manage-dialog";
import { useLibraryOrganize } from "@/components/library/library-organize-context";
import { Link } from "@/lib/i18n/navigation";
import { libraryApi } from "@/lib/library/client";
import { errorStatus, errorText } from "@/lib/library/errors";
import { flattenCollections } from "@/lib/library/projects";
import { toast } from "@/components/ui/toast";
import type { SavedView } from "@/lib/library/types";

const EMPTY_FILTER: ViewFilter = { version: 1, match: "all", rules: [] };

/**
 * 管理视图（弹窗）：视图列表（重命名 / 编辑筛选 / 删除）+ 叠在上面的编辑弹窗。
 * 2026-12-07 由独立页面改成弹窗。
 */
export function ViewsManageDialog({
  open,
  onOpenChange,
  views,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  views: SavedView[];
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const { collections } = useLibraryOrganize();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<SavedView | null>(null);
  const [name, setName] = useState("");
  const [filter, setFilter] = useState<ViewFilter>(EMPTY_FILTER);
  const [valid, setValid] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const collectionNames = useMemo(
    () => new Map(flattenCollections(collections).map((item) => [item.id, item.name])),
    [collections],
  );

  const startCreate = () => {
    setEditing(null);
    setName("");
    setFilter(EMPTY_FILTER);
    setValid(true);
    setError(null);
    setEditorOpen(true);
  };

  const startEdit = (view: SavedView) => {
    setEditing(view);
    setName(view.name);
    setFilter(view.filter as ViewFilter);
    setValid(true);
    setError(null);
    setEditorOpen(true);
  };

  const save = async () => {
    if (!name.trim() || !valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (editing) {
        await libraryApi(`/views/${editing.id}`, {
          method: "PATCH",
          body: JSON.stringify({ name: name.trim(), filter }),
        });
        toast.add({ title: t("viewUpdated"), type: "success" });
      } else {
        await libraryApi("/views", {
          method: "POST",
          body: JSON.stringify({ name: name.trim(), filter }),
        });
        toast.add({ title: t("viewSaved"), type: "success" });
      }
      setEditorOpen(false);
      router.refresh();
    } catch (caught) {
      // 400/422 在这个弹窗里几乎总是「筛选条件后端不认」：给具体文案，
      // 其余状态码走统一的本地化归类（不把后端英文原文抛给用户）。
      const status = errorStatus(caught);
      setError(status === 400 || status === 422 ? t("invalidFilter") : errorText(caught, t));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    // 错误交给 DeleteDialog 显示并保持弹窗打开；不要在这里吞掉，
    // 否则删除失败时弹窗会「成功关闭」，看起来像删掉了
    await libraryApi(`/views/${id}`, { method: "DELETE" });
    router.refresh();
  };

  const ruleText = (value: unknown): string => {
    if (Array.isArray(value)) return value.join(", ");
    if (typeof value === "boolean") return value ? t("yes") : t("no");
    return String(value);
  };

  const summarize = (viewFilter: ViewFilter): string => {
    if (viewFilter.groups && viewFilter.groups.length > 0) {
      return t("viewComplexFilter");
    }
    const rules = viewFilter.rules ?? [];
    if (rules.length === 0) return t("noConditions");
    return rules
      .slice(0, 3)
      .map((rule) => {
        const value =
          rule.field === "collection" && Array.isArray(rule.value)
            ? rule.value
                .map((id) => collectionNames.get(String(id)) ?? String(id).slice(0, 8))
                .join(", ")
            : rule.field === "status" || rule.field === "kind"
              ? // `in` 规则的 value 是数组：逐项翻译后拼接，不能把 "unread, queued" 当成 key
                (Array.isArray(rule.value) ? rule.value : [rule.value])
                  .map((item) => {
                    const key = `${rule.field === "status" ? "status" : "kind"}_${String(item)}`;
                    return t.has(key) ? t(key) : String(item);
                  })
                  .join(", ")
              : ruleText(rule.value);
        const fieldLabel = t.has(rule.field) ? t(rule.field) : rule.field;
        const opLabel = t.has(`op_${rule.op}`) ? t(`op_${rule.op}`) : rule.op;
        return `${fieldLabel} ${opLabel} ${value}`;
      })
      .join(" · ")
      .concat(rules.length > 3 ? ` +${rules.length - 3}` : "");
  };

  return (
    <ManageDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("manageViews")}
      description={t("viewsHint")}
    >
      <div className="mb-2 flex justify-end">
        <Button type="button" variant="outline" size="sm" onClick={startCreate}>
          <Plus data-icon="inline-start" /> {t("newView")}
        </Button>
      </div>

      {views.length === 0 ? (
        <LibraryEmpty
          icon={<BookOpen />}
          title={t("noViews")}
          description={t("noViewsHint")}
          className="border-0 py-6"
        />
      ) : (
        <div className="divide-y text-sm">
          {views.map((view) => (
            <div key={view.id} className="flex flex-wrap items-start gap-2 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    href={`/library?view=${view.id}`}
                    title={view.name}
                    onClick={() => onOpenChange(false)}
                    className="min-w-0 line-clamp-2 break-words font-medium hover:underline hover:underline-offset-2"
                  >
                    {view.name}
                  </Link>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {t("countPapers", { count: view.count })}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                  {summarize(view.filter as ViewFilter)}
                </p>
              </div>
              <span className="flex shrink-0 items-center gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("editView")}
                  title={t("editView")}
                  onClick={() => startEdit(view)}
                >
                  <Pencil aria-hidden />
                </Button>
                <DeleteDialog
                  label={view.name}
                  description={t("deleteViewHint")}
                  onDelete={() => remove(view.id)}
                />
              </span>
            </div>
          ))}
        </div>
      )}

      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing ? t("editView") : t("newView")}</DialogTitle>
            <DialogDescription>{t("viewEditorHint")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("viewName")}
              aria-label={t("viewName")}
              autoFocus
            />
            <ViewFilterEditor
              key={editing?.id ?? "new"}
              filter={filter}
              onChange={setFilter}
              onValidityChange={setValid}
            />
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditorOpen(false)} disabled={busy}>
              {t("cancel")}
            </Button>
            <Button type="button" onClick={() => void save()} disabled={busy || !name.trim() || !valid}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t("save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ManageDialog>
  );
}
