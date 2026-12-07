/**
 * 列表筛选 → paperdb filter DSL。
 *
 * paperdb 的 `GET /papers` 除了具名查询参数（q / status / kind / …），还接受
 * 一个 `filter=<base64url(JSON)>`，能表达具名参数覆盖不到的维度
 * （`venue.ccf.level`、`hasPdf`、`priority`、`addedAt` …）。
 *
 * 这里把「URL 上的快捷筛选」翻译成 DSL 并编码，页面与工具栏共用同一份：
 * - 具名参数能表达的（status / kind / year / starred / unfiled / ownership /
 *   tag / collection / q）继续走具名参数 —— 后端对它们有专门的索引路径；
 * - 只有 DSL 能表达的（`ccf` 等级、`pdf` 有无）才编码进 `filter`。
 *
 * ⚠ 编码必须与后端一致：`base64.urlsafe_b64encode(json)`，前端用
 * `btoa` + `-_` 替换并去掉 `=`（后端会自己补 padding）。
 */

export type FilterRule = {
  field: string;
  op: string;
  value: string | number | boolean | string[];
};

export type FilterPayload = {
  version: 1;
  match: "all" | "any";
  rules: FilterRule[];
};

/** URL 上的「只有 DSL 能表达」的快捷筛选键。 */
export const DSL_KEYS = ["ccf", "cas", "pdf", "top"] as const;
export type DslKey = (typeof DSL_KEYS)[number];

export function encodeFilter(payload: FilterPayload): string {
  const json = JSON.stringify(payload);
  const base64 =
    typeof Buffer === "undefined" ? btoa(unescape(encodeURIComponent(json))) : Buffer.from(json, "utf8").toString("base64");
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * 从 URL 参数取出 DSL 规则。
 *
 * - `ccf=A`（可逗号分隔多档）→ `venue.ccf.level in [A, B]`
 * - `cas=1` → `venue.cas.level eq "1"`
 * - `pdf=1` → `hasPdf eq true`
 * - `top=1` → `venue.cas.top eq true`
 *
 * 未知值一律丢弃：URL 是可手改的，写错时静默忽略比整页 400 更合理
 * （与 page.tsx 里 status / ownership 的白名单同一口径）。
 */
export function dslRulesFromParams(params: {
  ccf?: string | null;
  cas?: string | null;
  pdf?: string | null;
  top?: string | null;
}): FilterRule[] {
  const rules: FilterRule[] = [];
  const ccf = (params.ccf ?? "")
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter((item) => ["A", "B", "C"].includes(item));
  if (ccf.length > 0) rules.push({ field: "venue.ccf.level", op: "in", value: ccf });
  const cas = (params.cas ?? "").trim();
  if (["1", "2", "3", "4"].includes(cas)) rules.push({ field: "venue.cas.level", op: "eq", value: cas });
  if (params.pdf === "1") rules.push({ field: "hasPdf", op: "eq", value: true });
  if (params.top === "1") rules.push({ field: "venue.cas.top", op: "eq", value: true });
  return rules;
}

/** 组合成可直接放进 `listPapers({ filter })` 的编码串；没有规则时返回 undefined。 */
export function filterParamFromParams(params: {
  ccf?: string | null;
  cas?: string | null;
  pdf?: string | null;
  top?: string | null;
}): string | undefined {
  const rules = dslRulesFromParams(params);
  if (rules.length === 0) return undefined;
  return encodeFilter({ version: 1, match: "all", rules });
}

/** URL 上是否带了任何「可清除」的筛选（工具栏的「清除筛选」与空态判断都用它）。 */
export const CLEARABLE_KEYS = [
  "q",
  "status",
  "ownership",
  "kind",
  "year",
  "venue",
  "starred",
  "unfiled",
  ...DSL_KEYS,
] as const;

export function hasClearableFilters(params: URLSearchParams): boolean {
  return CLEARABLE_KEYS.some((key) => params.has(key));
}

/** 去掉全部筛选（保留 collection / project / view / tag / staged 这些「在看什么」的上下文）。 */
export function clearFiltersHref(params: URLSearchParams): string {
  const next = new URLSearchParams(params.toString());
  for (const key of [...CLEARABLE_KEYS, "cursor", "trail"]) next.delete(key);
  return `/library${next.size ? `?${next.toString()}` : ""}`;
}
