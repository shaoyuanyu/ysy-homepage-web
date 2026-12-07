"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Plus } from "lucide-react";

import { useLibraryOrganize } from "@/components/library/library-organize-context";
import { RailChip } from "@/components/library/rail-chip";
import { buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import { tagLabel } from "@/lib/library/format";
import { flattenTagPaths } from "@/lib/library/tags";
import { isImeComposing } from "@/lib/utils/ime";

/**
 * 详情页右栏的标签列表：可移除 + 可添加。
 *
 * 之前标签只能从操作条追加，加错/过时的标签在网页里没有任何移除入口，
 * 只能调 API。移除走 `DELETE /papers/{ref}/tags`（body `{paths}`），
 * 添加走 `POST /papers/{ref}/tags`；两者都是乐观更新 + 失败回滚 + toast。
 *
 * 2026-12-07 右栏重做：① 路径拆成「祖先 muted + 叶子正常色」，长路径不再是一整块
 * 同样式的灰字；② 输入框 + 加号不再常驻，改为 chip 末尾的「+ 添加标签」，点开才出现
 * （右栏是查证区，常驻一个输入框把整栏变成表单）。
 */

/** `topic/agentic-rl-attack/carrier-layer` → 祖先弱化、叶子强调。 */
function TagPath({ path }: { path: string }) {
  const parts = path.split("/").filter(Boolean);
  if (parts.length <= 1) return <>{tagLabel(path)}</>;
  const leaf = parts[parts.length - 1];
  const ancestors = parts.slice(0, -1).join("/");
  return (
    <>
      <span className="text-muted-foreground">{tagLabel(ancestors)} › </span>
      {tagLabel(leaf)}
    </>
  );
}

export function PaperTags({ paperId, tags }: { paperId: string; tags: string[] }) {
  const t = useTranslations("library");
  const router = useRouter();
  const { tags: tagTree } = useLibraryOrganize();
  const tagPaths = useMemo(() => flattenTagPaths(tagTree), [tagTree]);
  const [items, setItems] = useState(tags);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setItems(tags);
  }, [tags]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const remove = async (path: string) => {
    if (busy) return;
    const previous = items;
    setItems((current) => current.filter((item) => item !== path));
    setBusy(path);
    try {
      await libraryApi(`/papers/${paperId}/tags`, {
        method: "DELETE",
        body: JSON.stringify({ paths: [path] }),
      });
      toast.add({ title: t("tagRemoved"), type: "success" });
      router.refresh();
    } catch (caught) {
      setItems(previous);
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  const add = async () => {
    const path = draft.trim();
    if (!path || adding) return;
    setAdding(true);
    try {
      await libraryApi(`/papers/${paperId}/tags`, {
        method: "POST",
        body: JSON.stringify({ paths: [path] }),
      });
      setItems((current) => (current.includes(path) ? current : [...current, path]));
      setDraft("");
      setOpen(false);
      router.refresh();
    } catch (caught) {
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setAdding(false);
    }
  };

  const close = () => {
    setOpen(false);
    setDraft("");
  };

  return (
    <div className="space-y-1.5">
      {items.length === 0 && !open && (
        <p className="text-xs leading-5 text-muted-foreground">{t("noTags")}</p>
      )}

      <div className="flex flex-wrap items-start gap-1">
        {items.map((path) => (
          <RailChip
            key={path}
            href={`/library?tag=${encodeURIComponent(path)}`}
            title={path}
            busy={busy === path}
            disabled={busy !== null}
            removeLabel={t("removeTag", { name: path })}
            onRemove={() => void remove(path)}
          >
            <TagPath path={path} />
          </RailChip>
        ))}

        {open ? (
          <div className="flex w-full items-center gap-1.5">
            <Input
              ref={inputRef}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              list="library-tag-options-rail"
              onKeyDown={(event) => {
                // 组字中的 Enter 属于输入法（确认候选词），不能顺带添加标签——
                // 中文标签很常见，判据见 lib/utils/ime.ts
                if (isImeComposing(event.nativeEvent)) return;
                if (event.key === "Enter") void add();
                if (event.key === "Escape") close();
              }}
              onBlur={() => {
                if (!draft.trim()) close();
              }}
              placeholder={t("addTagPlaceholder")}
              aria-label={t("addTagPlaceholder")}
              className="text-xs"
            />
            <button
              type="button"
              data-slot="button"
              disabled={adding || !draft.trim()}
              onClick={() => void add()}
              aria-label={t("addTag")}
              title={t("addTag")}
              className={buttonVariants({ variant: "outline", size: "icon" })}
            >
              <Plus />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="inline-flex h-5 items-center gap-1 rounded-[6px] px-1.5 text-xs leading-4 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            <Plus className="size-3" aria-hidden />
            {t("addTagTrigger")}
          </button>
        )}
      </div>

      <datalist id="library-tag-options-rail">
        {tagPaths.map((path) => (
          <option key={path} value={path} />
        ))}
      </datalist>
    </div>
  );
}
