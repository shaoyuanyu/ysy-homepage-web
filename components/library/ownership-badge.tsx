"use client";

import { useTranslations } from "next-intl";
import { UserRound, Users } from "lucide-react";

import type { PaperOwnership } from "@/lib/library/types";
import { cn } from "@/lib/utils";

/** 本人/同组标记的色调：本人偏蓝色，同组偏绿色，避免和 CCF/CAS 的品牌色徽章混淆。 */
const TONE: Record<PaperOwnership, string> = {
  self: "border-sky-500/25 bg-sky-500/[0.08] text-sky-700 dark:text-sky-300",
  group:
    "border-emerald-500/25 bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-300",
};

/**
 * 论文归属徽章（本人 / 同组）。`ownership` 为空时不渲染——未标记是默认态，
 * 不占列表空间。
 */
export function OwnershipBadge({
  ownership,
  className,
  withIcon = true,
}: {
  ownership: PaperOwnership | null | undefined;
  className?: string;
  withIcon?: boolean;
}) {
  const t = useTranslations("library");
  if (!ownership) return null;
  const Icon = ownership === "self" ? UserRound : Users;
  return (
    <span
      title={t(`ownership_${ownership}`)}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium",
        TONE[ownership],
        className,
      )}
    >
      {withIcon && <Icon className="size-3" aria-hidden />}
      {t(`ownership_${ownership}`)}
    </span>
  );
}
