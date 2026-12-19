"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CalendarPlusIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { Link } from "@/lib/i18n/navigation";
import { encodeMessageId } from "@/lib/mail/id";

/**
 * 待确认的日程建议（judge 的 calendarIntent=suggest）。
 *
 * 模型认为「可能值得进日历、但拿不准」的日程只进 mailagentd 的待确认队列，
 * 站主在这里确认后才写 CalDAV；忽略后同一日程不会因为后续通知再次排队。
 * 接口经站内 /api/mail/agent/* 代理（owner 守卫在代理层），只展示 pending。
 */
type EventSuggestion = {
  id: number;
  messageId: string | null;
  title: string;
  start: string;
  end: string | null;
  location: string | null;
  description: string | null;
  reason: string;
  sourceSubject: string | null;
  createdAt: string;
};

function formatSuggestionWhen(start: string, end: string | null, locale: string): string {
  const s = new Date(start);
  if (Number.isNaN(s.getTime())) return start;
  const intl = locale === "zh" ? "zh-CN" : "en-US";
  const dateFmt = new Intl.DateTimeFormat(intl, {
    year: "numeric",
    month: "short",
    day: "numeric",
    weekday: "short",
  });
  const timeFmt = new Intl.DateTimeFormat(intl, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  let text = `${dateFmt.format(s)} ${timeFmt.format(s)}`;
  if (end) {
    const e = new Date(end);
    if (!Number.isNaN(e.getTime())) {
      const sameDay =
        s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth() && s.getDate() === e.getDate();
      text += sameDay
        ? `–${timeFmt.format(e)}`
        : ` – ${dateFmt.format(e)} ${timeFmt.format(e)}`;
    }
  }
  return text;
}

export function CalendarSuggestions({
  refreshKey,
  onAdded,
}: {
  refreshKey: number;
  onAdded: () => void;
}) {
  const t = useTranslations("calendar");
  const locale = useLocale();
  const [items, setItems] = useState<EventSuggestion[]>([]);
  const [busy, setBusy] = useState<{ id: number; action: "confirm" | "discard" } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/mail/agent/event-suggestions", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as { items?: EventSuggestion[] } | null;
      setItems(data?.items ?? []);
    } catch {
      // mail-agent 不可达时静默隐藏：这不是日历本身加载失败
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const decide = async (suggestion: EventSuggestion, action: "confirm" | "discard") => {
    if (busy) return;
    setBusy({ id: suggestion.id, action });
    try {
      const res = await fetch(`/api/mail/agent/event-suggestions/${suggestion.id}/${action}`, {
        method: "POST",
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        toast.add({ title: data?.error ?? t("suggestionFailed"), type: "error" });
        return;
      }
      setItems((prev) => prev.filter((s) => s.id !== suggestion.id));
      if (action === "confirm") {
        toast.add({ title: t("suggestionAdded"), type: "success" });
        // 父组件推进 reloadKey → 重取网格 / 列表（绕过 /api/calendar 的 30s 缓存）
        onAdded();
      } else {
        toast.add({ title: t("suggestionDismissed"), type: "success" });
      }
    } catch {
      toast.add({ title: t("suggestionFailed"), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  if (items.length === 0) return null;

  return (
    <section data-slot="calendar-suggestions" className="mb-4 rounded-xl border border-border bg-card p-4">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-sm font-medium">{t("suggestionsTitle")}</h2>
        <span className="text-xs text-muted-foreground">{items.length}</span>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">{t("suggestionsHint")}</p>
      <ul className="flex flex-col gap-2">
        {items.map((suggestion) => (
          <li
            key={suggestion.id}
            data-slot="calendar-suggestion-item"
            className="flex flex-wrap items-start gap-x-3 gap-y-2 rounded-lg border border-border p-3 text-sm"
          >
            <div className="min-w-0 flex-1">
              <p className="font-medium leading-snug break-words">{suggestion.title}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {formatSuggestionWhen(suggestion.start, suggestion.end, locale)}
                {suggestion.location ? ` · ${suggestion.location}` : ""}
              </p>
              {suggestion.reason && (
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{suggestion.reason}</p>
              )}
              {suggestion.messageId && suggestion.sourceSubject && (
                <Link
                  href={`/mail/message/${encodeMessageId(suggestion.messageId)}`}
                  className="mt-1.5 block truncate text-xs text-muted-foreground underline-offset-2 hover:underline"
                >
                  {t("suggestionSource", { subject: suggestion.sourceSubject })}
                </Link>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => void decide(suggestion, "confirm")}
              >
                {busy?.id === suggestion.id && busy.action === "confirm" ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <CalendarPlusIcon data-icon="default" />
                )}
                {t("suggestionAdd")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy !== null}
                onClick={() => void decide(suggestion, "discard")}
              >
                {busy?.id === suggestion.id && busy.action === "discard" ? (
                  <Spinner data-icon="inline-start" />
                ) : null}
                {t("suggestionDismiss")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
