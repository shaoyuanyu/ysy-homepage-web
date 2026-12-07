"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  ArrowUpDown,
  BookmarkPlus,
  Calendar,
  CircleDot,
  FileText,
  Layers,
  LayoutGrid,
  List,
  RotateCcw,
  Search,
  UserRound,
  X,
} from "lucide-react";

import { buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { useLibraryOrganize } from "@/components/library/library-organize-context";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import { OWNERSHIP_FILTERS, PAPER_KINDS, READING_STATUSES } from "@/lib/library/constants";
import {
  CLEARABLE_KEYS,
  clearFiltersHref,
  dslRulesFromParams,
  type FilterRule,
} from "@/lib/library/filters";
import { flattenCollections } from "@/lib/library/projects";
import { isImeComposing } from "@/lib/utils/ime";
import { CCF_LEVEL_TONE, TONE_DOT } from "@/lib/design/grade";
import type { TagNode } from "@/lib/library/types";
import { cn } from "@/lib/utils";

const ALL = "all";

/* ------------------------------------------------------------------ *
 * 工具栏的视觉规则（2026-12-07 用户报「这里太丑了」后重做）
 *
 * 1. **一行只有一种高度**：所有控件 32px（h-8，与站内 Input / SelectTrigger
 *    同高）。此前搜索框 36px、菜单 32px、分段 28px、chip 28px 并排，三种高度
 *    加上同色灰字，整条像一句没有标点的灰句子。
 * 2. **筛选菜单是「字段 + 值」**：字段名 muted、值在激活时转 foreground 并加粗，
 *    前面一枚 14px 图标标识维度。原先只有「全部状态」这类灰字，选中后变成
 *    「在读」——看不出筛的是什么。
 * 3. **快捷 chip 是软底药丸**（无描边，站内不要一排方框）：未选 `bg-muted/55`，
 *    选中反相 `bg-foreground text-background`。CCF / 中科院 chip 带等级色点，
 *    与 /ccf · /cas · /venues 同一套色相。
 * 4. **分组用发丝竖线**，不是靠间距猜：检索 │ 筛选 … 排序 + 布局。
 * ------------------------------------------------------------------ */

/** 筛选菜单：图标 + 字段名 + 值 + chevron，无边框，激活态上底色。 */
const selectTriggerClass = cn(
  "h-8 gap-1.5 rounded-lg border-0 bg-transparent px-2 text-sm text-muted-foreground shadow-none",
  "hover:bg-muted/60 hover:text-foreground",
  "focus-visible:bg-muted/60 focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
  "data-[active=true]:bg-muted data-[active=true]:text-foreground",
  "data-[active=true]:[&_[data-slot=select-value]]:font-medium",
  "dark:bg-transparent dark:hover:bg-muted",
  "[&_svg]:!size-3.5 [&_svg]:text-muted-foreground/60",
);

/** 快捷筛选 chip：软底药丸，选中反相。 */
const chipClass = cn(
  "inline-flex h-7 items-center gap-1.5 rounded-[6px] bg-muted/55 px-2 text-xs text-muted-foreground transition-colors",
  "hover:bg-muted hover:text-foreground",
  "aria-pressed:bg-foreground aria-pressed:text-background",
);

/** 行尾动作（保存为视图 / 清除筛选）：纯文字 ghost，不与筛选 chip 抢视觉重量。 */
const actionClass =
  "inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

/** 分组发丝线：窄屏下整组换行时隐藏，避免行尾挂一根竖线。 */
function Divider() {
  return <span aria-hidden className="hidden h-4 w-px bg-border sm:block" />;
}

function FilterSelect({
  label,
  icon: Icon,
  items,
  value,
  active,
  onChange,
}: {
  label: string;
  icon: typeof CircleDot;
  items: { value: string; label: string }[];
  value: string;
  /** 是否高亮（排序永远有值，不能用「值非空」判断） */
  active?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Select
      items={items}
      value={value || ALL}
      onValueChange={(next) => onChange(next === ALL ? "" : (next ?? ""))}
    >
      <SelectTrigger
        aria-label={label}
        data-active={active ? "true" : undefined}
        className={selectTriggerClass}
      >
        <Icon aria-hidden />
        <span className="shrink-0">{label}</span>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start" className="min-w-36">
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} label={item.label}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** 搜索范围：文献元数据 vs 全文（PDF 页 + 网页快照正文）。 */
function ModeSwitch({ mode, onChange }: { mode: string; onChange: (next: string) => void }) {
  const t = useTranslations("library");
  const options = [
    { value: "papers", label: t("searchModePapers") },
    { value: "fulltext", label: t("searchModeFulltext") },
  ];
  return (
    <div
      role="group"
      aria-label={t("searchMode")}
      className="inline-flex h-8 shrink-0 items-center gap-px rounded-lg bg-muted/65 p-[3px]"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={mode === option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            "h-full rounded-[6px] px-2.5 text-sm transition-colors",
            mode === option.value
              ? "bg-background text-foreground shadow-2xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

type ViewRule = FilterRule;

/** 把当前 URL 筛选翻译成视图 filter DSL；项目/视图上下文没有对应字段，不保存。 */
function filterFromSearch(params: URLSearchParams): ViewRule[] {
  const rules: ViewRule[] = [];
  const q = params.get("q")?.trim();
  if (q) rules.push({ field: "q", op: "contains", value: q });
  const status = params.get("status");
  if (status) rules.push({ field: "status", op: "eq", value: status });
  const ownership = params.get("ownership");
  if (ownership && (OWNERSHIP_FILTERS as readonly string[]).includes(ownership)) {
    rules.push({ field: "ownership", op: "eq", value: ownership });
  }
  const kind = params.get("kind");
  if (kind) rules.push({ field: "kind", op: "eq", value: kind });
  const year = params.get("year");
  if (year) rules.push({ field: "year", op: "eq", value: Number(year) });
  const tag = params.get("tag");
  if (tag) rules.push({ field: "tag", op: "eq", value: tag });
  const collection = params.get("collection");
  if (collection) rules.push({ field: "collection", op: "in", value: [collection] });
  if (params.get("starred") === "1") rules.push({ field: "starred", op: "eq", value: true });
  if (params.get("unfiled") === "1") rules.push({ field: "unfiled", op: "eq", value: true });
  if (params.get("staged") === "1") rules.push({ field: "staged", op: "eq", value: true });
  rules.push(
    ...dslRulesFromParams({
      ccf: params.get("ccf"),
      cas: params.get("cas"),
      pdf: params.get("pdf"),
      top: params.get("top"),
    }),
  );
  return rules;
}

function SaveViewButton({ rules }: { rules: ViewRule[] }) {
  const t = useTranslations("library");
  const router = useRouter();
  const { collections, tags } = useLibraryOrganize();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const collectionName = (id: string) =>
    flattenCollections(collections).find((item) => item.id === id)?.name ?? id.slice(0, 8);
  const tagPath = (path: string) => {
    const walk = (nodes: TagNode[]): string | undefined => {
      for (const node of nodes) {
        if (node.path === path) return node.path;
        const found = walk(node.children);
        if (found) return found;
      }
      return undefined;
    };
    return walk(tags) ?? path;
  };
  const ruleLabel = (rule: ViewRule) => {
    const value = Array.isArray(rule.value) ? rule.value.join(", ") : String(rule.value);
    if (rule.field === "q") return `${t("searchPlaceholder")}: ${value}`;
    if (rule.field === "status") {
      // `in` 规则的 value 是数组：逐项翻译后拼接
      const items = Array.isArray(rule.value) ? rule.value : [rule.value];
      return `${t("status")}: ${items
        .map((item) => {
          const key = `status_${String(item)}`;
          return t.has(key) ? t(key) : String(item);
        })
        .join(", ")}`;
    }
    if (rule.field === "ownership") return `${t("ownership")}: ${t(`ownership_${value}`)}`;
    if (rule.field === "kind") {
      const items = Array.isArray(rule.value) ? rule.value : [rule.value];
      return `${t("kind")}: ${items
        .map((item) => {
          const key = `kind_${String(item)}`;
          return t.has(key) ? t(key) : String(item);
        })
        .join(", ")}`;
    }
    if (rule.field === "collection")
      return `${t("collections")}: ${Array.isArray(rule.value) ? rule.value.map(collectionName).join(", ") : value}`;
    if (rule.field === "tag") return `${t("tags")}: ${tagPath(value)}`;
    if (rule.field === "starred") return t("starred");
    if (rule.field === "unfiled") return t("unfiled");
    if (rule.field === "staged") return t("withStaged");
    if (rule.field === "venue.ccf.level") return `CCF ${value}`;
    if (rule.field === "venue.cas.level") return `${t("cas")} ${value}`;
    if (rule.field === "venue.cas.top") return t("casTop");
    if (rule.field === "hasPdf") return t("hasPdf");
    return `${rule.field}: ${value}`;
  };

  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const view = await libraryApi<{ id: string }>("/views", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          filter: { version: 1, match: "all", rules },
        }),
      });
      toast.add({ title: t("viewSaved"), type: "success" });
      setOpen(false);
      setName("");
      router.refresh();
      router.push(`/library?view=${view.id}`);
    } catch (caught) {
      setError(errorText(caught, t));
    } finally {
      setBusy(false);
    }
  };

  if (rules.length === 0) return null;

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={actionClass}>
        <BookmarkPlus aria-hidden className="size-3.5" />
        {t("saveAsView")}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("saveAsView")}</DialogTitle>
            <DialogDescription>{t("saveAsViewHint")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("viewName")}
              aria-label={t("viewName")}
              autoFocus
              onKeyDown={(event) => {
                // 输入法组字中的回车是「选词」，不能提交
                if (isImeComposing(event.nativeEvent)) return;
                if (event.key === "Enter") void save();
              }}
            />
            <div className="flex flex-wrap gap-1.5">
              {rules.map((rule, index) => (
                <span
                  key={index}
                  className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                >
                  {ruleLabel(rule)}
                </span>
              ))}
            </div>
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <button
              type="button"
              data-slot="button"
              onClick={() => setOpen(false)}
              disabled={busy}
              className={buttonVariants({ variant: "outline" })}
            >
              {t("cancel")}
            </button>
            <button
              type="button"
              data-slot="button"
              onClick={() => void save()}
              disabled={busy || !name.trim()}
              className={buttonVariants()}
            >
              {t("save")}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function LibraryToolbar({ currentYear }: { currentYear: number }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const t = useTranslations("library");
  const [q, setQ] = useState(searchParams.get("q") ?? "");
  const inputRef = useRef<HTMLInputElement>(null);
  const mode = searchParams.get("mode") === "fulltext" ? "fulltext" : "papers";
  const layout = searchParams.get("layout") === "cards" ? "cards" : "table";

  // URL 上的 q 变化（前进/后退、侧栏切筛选、清空筛选）时同步输入框；
  // 否则客户端组件被复用，输入框会显示上一次的关键词
  useEffect(() => {
    setQ(searchParams.get("q") ?? "");
  }, [searchParams]);

  // 「/」聚焦搜索（GitHub / Linear 同款工具意图）：输入框/文本域里按 / 不拦截
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          "input, textarea, select, [data-slot='select-trigger'], [contenteditable='true']",
        )
      )
        return;
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const push = (next: URLSearchParams) => {
    next.delete("cursor");
    next.delete("trail");
    router.push(`/library${next.size ? `?${next.toString()}` : ""}`);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = new URLSearchParams(searchParams.toString());
    if (q.trim()) next.set("q", q.trim());
    else next.delete("q");
    push(next);
  };

  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    push(next);
  };

  /** chip 是开关：已选中再点一次即取消。 */
  const toggleParam = (key: string, value: string) => {
    const current = searchParams.get(key);
    setParam(key, current === value ? "" : value);
  };

  const hasClearable = CLEARABLE_KEYS.some((key) => searchParams.has(key));
  const viewRules = filterFromSearch(searchParams);
  const canSaveView = !searchParams.has("project") && !searchParams.has("view");

  // 已生效的筛选一律由控件自己表达（菜单激活态 / chip 反相 / 输入框的清除钮），
  // 不再另起一行「可移除 chip」——那一行与高亮后的控件完全重复。
  const rawOwnership = searchParams.get("ownership");
  const appliedOwnership =
    rawOwnership && (OWNERSHIP_FILTERS as readonly string[]).includes(rawOwnership)
      ? rawOwnership
      : null;
  const appliedYear = searchParams.get("year");
  const appliedCcf = searchParams.get("ccf");
  const appliedCas = searchParams.get("cas");

  return (
    <div className="@container space-y-2">
      {/* 第一行：检索 + 筛选（靠左）· 排序 + 布局（靠右）。
          容器窄于 1000px（1280 屏 + 侧栏）时搜索框独占一行、控件整体落到第二行，
          否则搜索框只剩 200px、占位符被截断；用容器查询而不是视口断点——决定
          宽度的是这张卡的宽度，不是窗口。 */}
      <div className="flex flex-wrap items-center gap-2">
        <form onSubmit={submit} className="min-w-0 basis-full @[1000px]:flex-1">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={inputRef}
              value={q}
              onChange={(event) => setQ(event.target.value)}
              placeholder={mode === "fulltext" ? t("searchFulltextPlaceholder") : t("searchPlaceholder")}
              aria-label={t("searchPlaceholder")}
              className="pl-8 pr-9"
            />
            {!q && (
              <kbd
                aria-hidden
                className="pointer-events-none absolute right-2 top-1/2 hidden h-5 min-w-5 -translate-y-1/2 items-center justify-center rounded border border-border/70 bg-background px-1 font-mono text-xs text-muted-foreground/60 sm:flex"
              >
                /
              </kbd>
            )}
            {q && (
              <button
                type="button"
                aria-label={t("clearSearch")}
                onClick={() => {
                  setQ("");
                  setParam("q", "");
                }}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            )}
          </div>
        </form>

        <ModeSwitch
          mode={mode}
          onChange={(next) => {
            const params = new URLSearchParams(searchParams.toString());
            if (next === "fulltext") params.set("mode", "fulltext");
            else params.delete("mode");
            push(params);
          }}
        />
        <Divider />
        <FilterSelect
          label={t("status")}
          icon={CircleDot}
          value={searchParams.get("status") ?? ""}
          active={Boolean(searchParams.get("status"))}
          items={[
            { value: ALL, label: t("filterAll") },
            ...READING_STATUSES.map((status) => ({ value: status, label: t(`status_${status}`) })),
          ]}
          onChange={(value) => setParam("status", value)}
        />
        <FilterSelect
          label={t("ownership")}
          icon={UserRound}
          value={appliedOwnership ?? ""}
          active={Boolean(appliedOwnership)}
          items={[
            { value: ALL, label: t("filterAll") },
            ...OWNERSHIP_FILTERS.map((value) => ({ value, label: t(`ownership_${value}`) })),
          ]}
          onChange={(value) => setParam("ownership", value)}
        />
        <FilterSelect
          label={t("kind")}
          icon={Layers}
          value={searchParams.get("kind") ?? ""}
          active={Boolean(searchParams.get("kind"))}
          items={[
            { value: ALL, label: t("filterAll") },
            ...PAPER_KINDS.map((kind) => ({ value: kind, label: t(`kind_${kind}`) })),
          ]}
          onChange={(value) => setParam("kind", value)}
        />

        <div className="flex items-center gap-1 @[1000px]:ml-auto">
          <FilterSelect
            label={t("sort")}
            icon={ArrowUpDown}
            value={searchParams.get("sort") ?? "added"}
            active={(searchParams.get("sort") ?? "added") !== "added"}
            items={[
              { value: "added", label: t("sortAdded") },
              { value: "updated", label: t("sortUpdated") },
              { value: "year", label: t("sortYear") },
              { value: "title", label: t("sortTitle") },
            ]}
            onChange={(value) => setParam("sort", value)}
          />
          {/* 表格 / 卡片：桌面端此前永远看不到卡片视图 */}
          <div
            role="group"
            aria-label={t("layout")}
            className="hidden h-8 items-center gap-px rounded-lg bg-muted/65 p-[3px] md:inline-flex"
          >
            {(
              [
                { value: "table", Icon: List, label: t("layoutTable") },
                { value: "cards", Icon: LayoutGrid, label: t("layoutCards") },
              ] as const
            ).map(({ value, Icon, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={layout === value}
                aria-label={label}
                title={label}
                onClick={() => setParam("layout", value === "table" ? "" : value)}
                className={cn(
                  "flex size-[26px] items-center justify-center rounded-[6px] transition-colors",
                  layout === value
                    ? "bg-background text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-3.5" />
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 第二行：快捷筛选（靠左）· 保存为视图 / 清除筛选（靠右） */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-0.5 text-xs text-muted-foreground">{t("quickFilters")}</span>
        {(["A", "B"] as const).map((level) => (
          <button
            key={level}
            type="button"
            aria-pressed={appliedCcf === level}
            onClick={() => toggleParam("ccf", level)}
            className={chipClass}
          >
            <span aria-hidden className={cn("size-1.5 rounded-full", TONE_DOT[CCF_LEVEL_TONE[level]])} />
            CCF-{level}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={appliedCas === "1"}
          onClick={() => toggleParam("cas", "1")}
          className={chipClass}
        >
          <span aria-hidden className={cn("size-1.5 rounded-full", TONE_DOT.red)} />
          {t("casZone1")}
        </button>
        <button
          type="button"
          aria-pressed={searchParams.get("pdf") === "1"}
          onClick={() => toggleParam("pdf", "1")}
          className={chipClass}
        >
          <FileText aria-hidden className="size-3 opacity-70" />
          {t("hasPdf")}
        </button>
        <button
          type="button"
          aria-pressed={appliedYear === String(currentYear)}
          onClick={() => toggleParam("year", String(currentYear))}
          className={chipClass}
        >
          <Calendar aria-hidden className="size-3 opacity-70" />
          {t("thisYear", { year: currentYear })}
        </button>
        <div className="ml-auto flex items-center gap-1">
          {canSaveView && <SaveViewButton rules={viewRules} />}
          {hasClearable && (
            <button
              type="button"
              onClick={() => router.push(clearFiltersHref(searchParams))}
              className={actionClass}
            >
              <RotateCcw aria-hidden className="size-3.5" />
              {t("clearFilters")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
