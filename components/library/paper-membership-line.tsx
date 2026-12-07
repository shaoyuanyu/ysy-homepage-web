"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Folder, FolderCog, Target } from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Link } from "@/lib/i18n/navigation";
import type { PaperMembershipRef } from "@/lib/library/projects";
import { cn } from "@/lib/utils";

/**
 * 列表行/卡片里的归属：论文属于哪些集合、哪些项目。
 *
 * 上一版是带边框的 chip + 每行常驻一枚虚线「归类」按钮，几十行铺开时满屏小框，
 * 把行高撑到 90–100px。现在降为**安静的文字条目**（图标 + 名称，悬停才出下划线），
 * 与 `#topic` 标签同一视觉重量；「归类」按钮在桌面收进行内悬停操作（见 paper-table），
 * 只有窄屏卡片才保留一个可点的入口。
 *
 * ⚠ **名称不许单行截断**（2026-12-06 用户报「项目名称显示不全，很难受」）：
 * 旧写法是 `max-w-40`（160px）+ `truncate`，25 字符的「Safe Agentic Training Sys」
 * 就已经被砍成「Safe Agentic Training S…」。项目/集合名是用户自己起的长串，
 * 截断等于没给名字。现在条目宽度放开到整行（`max-w-full`），一行放不下时由
 * `flex-wrap` 整条换到下一行，名称最多两行（`line-clamp-2`），仍放不下才截断，
 * 完整名称由 `title` 悬浮提示兜底。
 */
// ⚠ leading-5：行盒与标题行 / 作者行 / venue 行同为 20px，整行才落在同一套行距上
// （原 leading-4 = 16px，与相邻列的 20px 行盒错开 4px）。
const itemClass =
  "inline-flex max-w-full min-w-0 items-start gap-1 text-xs leading-5 text-muted-foreground transition-colors hover:text-foreground hover:underline hover:underline-offset-2";

const PER_KIND = 2;

function iconFor(kind: PaperMembershipRef["kind"]) {
  return kind === "collection" ? Folder : Target;
}

function hrefFor(item: PaperMembershipRef): string {
  return item.kind === "collection"
    ? `/library?collection=${item.id}`
    : `/library?project=${item.id}`;
}

function MembershipLink({ item }: { item: PaperMembershipRef }) {
  const Icon = iconFor(item.kind);
  return (
    <Link href={hrefFor(item)} title={item.name} className={itemClass}>
      <Icon className="mt-1 size-3 shrink-0 opacity-70" aria-hidden />
      <span className="line-clamp-2 min-w-0 break-words">{item.name}</span>
    </Link>
  );
}

function MembershipGroup({ label, items }: { label: string; items: PaperMembershipRef[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <p className="px-1.5 pb-0.5 text-xs font-medium text-muted-foreground/70">{label}</p>
      <div className="space-y-0.5">
        {items.map((item) => (
          <Link
            key={`${item.kind}:${item.id}`}
            href={hrefFor(item)}
            title={item.name}
            className="flex min-w-0 items-start gap-1.5 rounded px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {(() => {
              const Icon = iconFor(item.kind);
              return <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden />;
            })()}
            <span className="line-clamp-2 min-w-0 break-words leading-4">{item.name}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

export function PaperMembershipLine({
  memberships,
  onOrganize,
}: {
  memberships: PaperMembershipRef[];
  /** 窄屏卡片保留的「归类」入口；桌面行内的入口在悬停操作里 */
  onOrganize?: () => void;
}) {
  const t = useTranslations("library");
  const [open, setOpen] = useState(false);

  if (memberships.length === 0 && !onOrganize) return null;

  // 两类各露 2 个：只按总数截断时，集合多的时候项目会整个被藏进 +N，
  // 而「在哪些项目里」恰恰是写作时最需要一眼看到的。
  const collections = memberships.filter((item) => item.kind === "collection");
  const projects = memberships.filter((item) => item.kind === "project");
  const visible = [...collections.slice(0, PER_KIND), ...projects.slice(0, PER_KIND)];
  const hidden = [...collections.slice(PER_KIND), ...projects.slice(PER_KIND)];

  return (
    <div className="flex min-w-0 flex-wrap items-start gap-x-3">
      {visible.map((item) => (
        <MembershipLink key={`${item.kind}:${item.id}`} item={item} />
      ))}
      {hidden.length > 0 && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-expanded={open}
                aria-label={t("organizeMore", { count: hidden.length })}
                title={t("organizeMore", { count: hidden.length })}
                className="text-xs leading-5 tabular-nums text-muted-foreground/70 transition-colors hover:text-foreground"
              />
            }
          >
            +{hidden.length}
          </PopoverTrigger>
          <PopoverContent align="start" className="w-72 p-2">
            <div className="space-y-2">
              <MembershipGroup label={t("organizeCollections")} items={collections} />
              <MembershipGroup label={t("organizeProjects")} items={projects} />
            </div>
          </PopoverContent>
        </Popover>
      )}
      {onOrganize && (
        <button
          type="button"
          onClick={onOrganize}
          aria-label={t("organize")}
          title={t("organize")}
          className={cn(itemClass, "hover:no-underline")}
        >
          <FolderCog className="mt-1 size-3 shrink-0 opacity-70" aria-hidden /> {t("organize")}
        </button>
      )}
    </div>
  );
}
