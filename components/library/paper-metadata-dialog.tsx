"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Loader2, Pencil } from "lucide-react";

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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { libraryApi } from "@/lib/library/client";
import { PAPER_KINDS } from "@/lib/library/constants";
import { errorText } from "@/lib/library/errors";
import type { PaperDetail } from "@/lib/library/types";

/**
 * 论文元数据编辑：修正 PDF/检索导入时识别错的标题、年份、类型、citekey 等。
 *
 * 受控弹窗（`open` / `onOpenChange`）：触发器在页头的「⋯」菜单里，菜单项点下去
 * 只负责把 `open` 置真——自带触发器的写法在菜单里会把两个浮层叠在一起。
 *
 * `userLockedFields` 是后端记下的「用户手改过的字段」：这些字段不会再被
 * enrichment 覆盖，界面上必须标出来，否则用户不知道自己的修正会被保留。
 */
export function PaperMetadataDialog({
  paper,
  open,
  onOpenChange,
}: {
  paper: PaperDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("library");
  const router = useRouter();
  const [title, setTitle] = useState(paper.title);
  const [kind, setKind] = useState(paper.kind);
  const [year, setYear] = useState(String(paper.year));
  const [citekey, setCitekey] = useState(paper.citekey);
  const [abstract, setAbstract] = useState(paper.abstract ?? "");
  const [volume, setVolume] = useState(paper.volume ?? "");
  const [issue, setIssue] = useState(paper.issue ?? "");
  const [pages, setPages] = useState(paper.pages ?? "");
  const [institution, setInstitution] = useState(paper.institution ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(paper.title);
    setKind(paper.kind);
    setYear(String(paper.year));
    setCitekey(paper.citekey);
    setAbstract(paper.abstract ?? "");
    setVolume(paper.volume ?? "");
    setIssue(paper.issue ?? "");
    setPages(paper.pages ?? "");
    setInstitution(paper.institution ?? "");
    setError(null);
  }, [open, paper]);

  const locked = new Set(paper.userLockedFields.map((field) => field.toLowerCase()));
  const lockedHint = (field: string) =>
    locked.has(field) ? (
      <span
        title={t("fieldLocked")}
        className="ml-1.5 rounded bg-muted px-1 py-0.5 text-xs font-normal text-muted-foreground"
      >
        {t("fieldLocked")}
      </span>
    ) : null;

  // 类型下拉必须能显示当前值：后端枚举比 UI 选项多（dataset / other / book），
  // 缺项时 Select 会显示空值，用户以为类型丢了。
  const kindValues = (PAPER_KINDS as readonly string[]).includes(kind)
    ? [...PAPER_KINDS]
    : [...PAPER_KINDS, kind];
  const kindItems = kindValues.map((item) => ({ value: item, label: t(`kind_${item}`) }));

  const save = async () => {
    if (!title.trim() || !citekey.trim() || saving) return;
    const parsedYear = Number(year);
    if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 2100) {
      setError(t("invalidYear"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await libraryApi(`/papers/${paper.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          title: title.trim(),
          kind,
          year: parsedYear,
          citekey: citekey.trim(),
          abstract: abstract.trim() || null,
          volume: volume.trim() || null,
          issue: issue.trim() || null,
          pages: pages.trim() || null,
          institution: institution.trim() || null,
        }),
      });
      toast.add({ title: t("metadataSaved"), type: "success" });
      onOpenChange(false);
      router.refresh();
    } catch (caught) {
      setError(errorText(caught, t));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Pencil className="size-4" /> {t("editMetadata")}
          </DialogTitle>
          <DialogDescription>{t("editMetadataHint")}</DialogDescription>
        </DialogHeader>

        <div className="grid max-h-[60svh] gap-3 overflow-y-auto pr-1 sm:grid-cols-2">
          <label className="block text-xs font-medium sm:col-span-2">
            {t("paperTitle")}
            {lockedHint("title")}
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="mt-1"
              autoFocus
            />
          </label>
          <label className="block text-xs font-medium">
            {t("kind")}
            {lockedHint("kind")}
            <Select
              items={kindItems}
              value={kind}
              onValueChange={(next) => setKind((next ?? kind) as PaperDetail["kind"])}
            >
              <SelectTrigger className="mt-1 w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {kindItems.map((item) => (
                  <SelectItem key={item.value} value={item.value} label={item.label}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="block text-xs font-medium">
            {t("year")}
            {lockedHint("year")}
            <Input
              value={year}
              onChange={(event) => setYear(event.target.value)}
              inputMode="numeric"
              className="mt-1 tabular-nums"
            />
          </label>
          <label className="block text-xs font-medium">
            {t("citekey")}
            {lockedHint("citekey")}
            <Input
              value={citekey}
              onChange={(event) => setCitekey(event.target.value)}
              className="mt-1 font-mono text-xs"
            />
          </label>
          <label className="block text-xs font-medium">
            {t("volume")}
            {lockedHint("volume")}
            <Input value={volume} onChange={(event) => setVolume(event.target.value)} className="mt-1" />
          </label>
          <label className="block text-xs font-medium">
            {t("issue")}
            {lockedHint("issue")}
            <Input value={issue} onChange={(event) => setIssue(event.target.value)} className="mt-1" />
          </label>
          <label className="block text-xs font-medium">
            {t("pages")}
            {lockedHint("pages")}
            <Input value={pages} onChange={(event) => setPages(event.target.value)} className="mt-1" />
          </label>
          <label className="block text-xs font-medium sm:col-span-2">
            {t("institution")}
            {lockedHint("institution")}
            <Input
              value={institution}
              onChange={(event) => setInstitution(event.target.value)}
              className="mt-1"
            />
          </label>
          <label className="block text-xs font-medium sm:col-span-2">
            {t("abstract")}
            {lockedHint("abstract")}
            <textarea
              value={abstract}
              onChange={(event) => setAbstract(event.target.value)}
              rows={5}
              className="mt-1 w-full rounded-lg border-2 border-input bg-transparent p-2 text-sm leading-relaxed outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 dark:bg-input/30"
            />
          </label>
          {error && (
            <p role="alert" className="text-xs text-destructive sm:col-span-2">
              {error}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            {t("cancel")}
          </Button>
          <Button
            type="button"
            onClick={() => void save()}
            disabled={saving || !title.trim() || !citekey.trim()}
          >
            {saving && <Loader2 className="size-4 animate-spin" />}
            {t("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
