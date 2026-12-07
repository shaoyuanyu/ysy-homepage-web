"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Activity, Check, Copy, Database, KeyRound, Link2, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { LibraryPanel } from "@/components/library/primitives";
import { cn } from "@/lib/utils";
import { libraryApi } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";
import { flattenCollections } from "@/lib/library/projects";
import type {
  CollectionNode,
  ExportToken,
  ExportTokenCreated,
  Meta,
  Project,
  Token,
  TokenCreated,
} from "@/lib/library/types";
import { bytesLabel, compactDate } from "@/lib/library/format";

const personalScopes = [
  "papers:read",
  "papers:write",
  "organize:write",
  "pdf:read",
  "pdf:write",
  "annotations:write",
  "exports:read",
];

export function SettingsPanel({
  meta,
  tokens: initialTokens,
  exports: initialExports,
  collections,
  projects,
}: {
  /** 服务状态由页面负责：后端不可达时页面直接给错误态，不会把 null 传进来。 */
  meta: Meta;
  tokens: Token[];
  exports: ExportToken[];
  collections: CollectionNode[];
  projects: Project[];
}) {
  const t = useTranslations("library");
  const [tokens, setTokens] = useState(initialTokens);
  const [exportTokens, setExportTokens] = useState(initialExports);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(personalScopes);
  const [created, setCreated] = useState<TokenCreated | null>(null);
  const [exportCreated, setExportCreated] = useState<ExportTokenCreated | null>(null);
  const [exportName, setExportName] = useState("Zotero / Overleaf");
  const [exportScope, setExportScope] = useState<"library" | "collection" | "project">(
    "library",
  );
  const [exportScopeId, setExportScopeId] = useState("");
  const [exportAbstract, setExportAbstract] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const call = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (caught) {
      // 令牌/导出链接的创建与撤销都是写操作：失败必须让用户知道
      toast.add({ title: errorText(caught, t), type: "error" });
    } finally {
      setBusy(false);
    }
  };

  const createToken = () => call(async () => {
    const token = await libraryApi<TokenCreated>("/tokens", {
      method: "POST",
      body: JSON.stringify({ name: name.trim() || "paperdb", scopes }),
    });
    setCreated(token);
    setTokens((current) => [{ ...token, token: undefined } as unknown as Token, ...current]);
    setName("");
  });

  const createExport = () => call(async () => {
    if (exportScope !== "library" && !exportScopeId) return;
    const token = await libraryApi<ExportTokenCreated>("/export-tokens", {
      method: "POST",
      body: JSON.stringify({
        name: exportName,
        scopeType: exportScope,
        ...(exportScope !== "library" ? { scopeId: exportScopeId } : {}),
        includeAbstract: exportAbstract,
      }),
    });
    setExportCreated(token);
    setExportTokens((current) => [
      {
        id: token.id,
        name: token.name,
        prefix: token.prefix,
        scopeType: token.scopeType,
        scopeId: token.scopeId,
        includeAbstract: exportAbstract,
        createdAt: token.createdAt,
        lastAccessedAt: null,
        accessCount: 0,
        revokedAt: null,
      },
      ...current,
    ]);
  });

  const revokeToken = (id: string) => call(async () => {
    await libraryApi(`/tokens/${id}`, { method: "DELETE" });
    setTokens((current) => current.map((token) => token.id === id ? { ...token, revokedAt: new Date().toISOString() } : token));
  });

  const revokeExport = (id: string) => call(async () => {
    await libraryApi(`/export-tokens/${id}`, { method: "DELETE" });
    setExportTokens((current) => current.map((token) => token.id === id ? { ...token, revokedAt: new Date().toISOString() } : token));
  });

  const copy = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      setTimeout(() => setCopied(null), 1600);
    } catch {
      // 剪贴板不可用（无权限 / 非安全上下文）：不能假装复制成功
      toast.add({ title: t("actionFailed"), type: "error" });
    }
  };

  const collectionOptions = flattenCollections(collections);
  const scopeLabel = (token: ExportToken) => {
    if (token.scopeType === "collection") {
      const name = collectionOptions.find((item) => item.id === token.scopeId)?.name;
      return `${t("exportScopeCollection")}: ${name ?? token.scopeId?.slice(0, 8)}`;
    }
    if (token.scopeType === "project") {
      const name = projects.find((item) => item.id === token.scopeId)?.name;
      return `${t("exportScopeProject")}: ${name ?? token.scopeId?.slice(0, 8)}`;
    }
    if (token.scopeType === "paper") return t("exportScopePaper");
    return t("exportScopeLibrary");
  };

  return (
    <div className="space-y-4">
      <LibraryPanel
        title={
          <span className="flex items-center gap-2">
            <Activity className="size-4" aria-hidden /> {t("paperdbStatus")}
          </span>
        }
      >
        <dl className="grid gap-3 text-xs sm:grid-cols-3">
          <div className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">{t("version")}</dt>
            <dd className="font-mono text-sm">{meta.version}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">{t("storage")}</dt>
            <dd className="text-sm tabular-nums">
              {meta.storage.backend} · {bytesLabel(meta.storage.bytesUsed)}
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-muted-foreground">{t("datasets")}</dt>
            <dd className="break-words text-sm">
              {meta.datasets.map((item) => `${item.scheme} ${item.version}`).join(" · ")}
            </dd>
          </div>
        </dl>
      </LibraryPanel>

      <LibraryPanel
        title={
          <span className="flex items-center gap-2">
            <KeyRound className="size-4" aria-hidden /> {t("personalTokens")}
          </span>
        }
      >
        <p className="text-xs text-muted-foreground">{t("personalTokensHint")}</p>
        <div className="mt-3 flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">{t("tokenName")}</span>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                className="w-48"
                placeholder={t("tokenNamePlaceholder")}
              />
            </label>
            {/* 这一页唯一的黑色主操作；导出链接的创建用 outline，避免两个黑按钮抢焦点 */}
            <Button type="button" onClick={() => void createToken()} disabled={busy}>
              {t("createToken")}
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {personalScopes.map((scope) => {
              const active = scopes.includes(scope);
              return (
                <button
                  key={scope}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    setScopes((current) =>
                      current.includes(scope)
                        ? current.filter((item) => item !== scope)
                        : [...current, scope],
                    )
                  }
                  className={cn(
                    "inline-flex h-7 items-center gap-1 rounded-full border px-2.5 font-mono text-xs transition-colors",
                    active
                      ? "border-foreground/30 bg-foreground/[0.07] font-medium text-foreground"
                      : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  {active && <Check className="size-3" aria-hidden />}
                  {scope}
                </button>
              );
            })}
          </div>
        </div>
        {created && (
          <div className="mt-3 rounded-lg border bg-muted/40 p-2 text-xs">
            <p className="font-medium">{t("tokenOnce")}</p>
            <div className="mt-1 flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all font-mono text-xs">{created.token}</code>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label={t("copy")}
                onClick={() => void copy(created.token, "token")}
                className="shrink-0"
              >
                {copied === "token" ? <Check aria-hidden /> : <Copy aria-hidden />}
              </Button>
            </div>
          </div>
        )}
        <div className="mt-3 divide-y text-xs">
          {tokens.map((token) => (
            // 两行：名称/前缀/时间/操作一行，权限列表独占一行（7 个 scope 挤在同一行
            // 会在手机上把名称和日期拆得七零八落）
            <div key={token.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2">
              <span className="font-medium">{token.name}</span>
              <code className="font-mono text-xs text-muted-foreground">{token.prefix}…</code>
              <span className="ml-auto tabular-nums text-muted-foreground">
                {token.lastUsedAt ? compactDate(token.lastUsedAt) : t("neverUsed")}
              </span>
              {token.revokedAt ? (
                <span className="text-destructive">{t("revoked")}</span>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void revokeToken(token.id)}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  {t("revoke")}
                </Button>
              )}
              <span className="basis-full text-muted-foreground">{token.scopes.join(", ")}</span>
            </div>
          ))}
          {tokens.length === 0 && <p className="py-2 text-muted-foreground">{t("noTokens")}</p>}
        </div>
      </LibraryPanel>

      <LibraryPanel
        title={
          <span className="flex items-center gap-2">
            <Link2 className="size-4" aria-hidden /> {t("exportLinks")}
          </span>
        }
      >
        <p className="text-xs text-muted-foreground">{t("exportLinksHint")}</p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">{t("tokenName")}</span>
            <Input
              value={exportName}
              onChange={(event) => setExportName(event.target.value)}
              className="w-48"
              aria-label={t("createExportLink")}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">{t("exportScope")}</span>
            <Select
              items={[
                { value: "library", label: t("exportScopeLibrary") },
                { value: "collection", label: t("exportScopeCollection") },
                { value: "project", label: t("exportScopeProject") },
              ]}
              value={exportScope}
              onValueChange={(next) => {
                setExportScope((next as typeof exportScope) ?? "library");
                setExportScopeId("");
              }}
            >
              <SelectTrigger className="w-36" aria-label={t("exportScope")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="library" label={t("exportScopeLibrary")}>
                  {t("exportScopeLibrary")}
                </SelectItem>
                <SelectItem value="collection" label={t("exportScopeCollection")}>
                  {t("exportScopeCollection")}
                </SelectItem>
                <SelectItem value="project" label={t("exportScopeProject")}>
                  {t("exportScopeProject")}
                </SelectItem>
              </SelectContent>
            </Select>
          </label>
          {exportScope !== "library" && (
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">{t("exportTarget")}</span>
              <Select
                items={
                  exportScope === "collection"
                    ? collectionOptions.map((option) => ({
                        value: option.id,
                        label: `${"— ".repeat(option.depth)}${option.name}`,
                      }))
                    : projects.map((project) => ({ value: project.id, label: project.name }))
                }
                value={exportScopeId || undefined}
                onValueChange={(next) => setExportScopeId(next ?? "")}
              >
                <SelectTrigger className="w-48" aria-label={t("exportTarget")}>
                  <SelectValue placeholder={t("exportTarget")} />
                </SelectTrigger>
                <SelectContent>
                  {(exportScope === "collection"
                    ? collectionOptions.map((option) => ({
                        value: option.id,
                        label: `${"— ".repeat(option.depth)}${option.name}`,
                      }))
                    : projects.map((project) => ({ value: project.id, label: project.name }))
                  ).map((item) => (
                    <SelectItem key={item.value} value={item.value} label={item.label}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}
          <label className="flex items-center gap-1.5 pb-2 text-xs">
            <input
              type="checkbox"
              checked={exportAbstract}
              onChange={(event) => setExportAbstract(event.target.checked)}
              className="size-4 accent-foreground"
            />
            {t("exportIncludeAbstract")}
          </label>
          <Button
            type="button"
            variant="outline"
            onClick={() => void createExport()}
            disabled={busy || (exportScope !== "library" && !exportScopeId)}
          >
            {t("createExportLink")}
          </Button>
        </div>
        {exportCreated && (
          <div className="mt-3 rounded-lg border bg-muted/40 p-2 text-xs">
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all font-mono text-xs">{exportCreated.url}</code>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label={t("copy")}
                onClick={() => void copy(exportCreated.url, "export")}
                className="shrink-0"
              >
                {copied === "export" ? <Check aria-hidden /> : <Copy aria-hidden />}
              </Button>
            </div>
          </div>
        )}
        <div className="mt-3 divide-y text-xs">
          {exportTokens.map((token) => (
            <div key={token.id} className="flex flex-wrap items-center gap-2 py-2">
              <span className="font-medium">{token.name}</span>
              <span className="text-muted-foreground">{scopeLabel(token)}</span>
              <span className="tabular-nums text-muted-foreground">
                {t("accessCount", { count: token.accessCount })}
              </span>
              <span className="ml-auto tabular-nums text-muted-foreground">
                {compactDate(token.createdAt)}
              </span>
              {token.revokedAt ? (
                <span className="text-destructive">{t("revoked")}</span>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("revoke")}
                  title={t("revoke")}
                  onClick={() => void revokeExport(token.id)}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 aria-hidden />
                </Button>
              )}
            </div>
          ))}
          {exportTokens.length === 0 && <p className="py-2 text-muted-foreground">{t("noExportLinks")}</p>}
        </div>
      </LibraryPanel>

      <LibraryPanel
        title={
          <span className="flex items-center gap-2">
            <Database className="size-4" aria-hidden /> {t("datasets")}
          </span>
        }
      >
        <div className="space-y-1 text-xs">
          {meta.datasets.map((dataset) => (
            <div
              key={`${dataset.scheme}-${dataset.version}`}
              className="flex flex-wrap items-center gap-2"
            >
              <span className="font-mono text-xs font-medium uppercase">{dataset.scheme}</span>
              <span className="tabular-nums">{dataset.version}</span>
              {/* label 与「scheme + version」重复时不再重复打印（上游就是这么给的） */}
              {dataset.label.trim().toLowerCase() !==
                `${dataset.scheme} ${dataset.version}`.trim().toLowerCase() && (
                <span className="text-muted-foreground">{dataset.label}</span>
              )}
              {dataset.isCurrent && (
                <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
                  {t("current")}
                </span>
              )}
            </div>
          ))}
        </div>
      </LibraryPanel>
    </div>
  );
}
