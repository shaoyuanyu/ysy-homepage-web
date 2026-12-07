import type { PaperDetail, PaperSummary, VenueRef } from "@/lib/library/types";

/** 作者行：前 `limit` 位 + `et al.`（学术惯例，中英界面通用）。 */
export function authorLine(authors: { displayName: string }[], limit = 3): string {
  if (!authors.length) return "";
  const names = authors.slice(0, limit).map((author) => author.displayName);
  return authors.length > limit ? `${names.join(", ")} et al.` : names.join(", ");
}

/** 详情页的完整发表信息：`NDSS 2026`。 */
export function venueLine(venue: VenueRef | null): string {
  if (!venue) return "—";
  const name = venue.abbrev ?? venue.fullName;
  return venue.edition ? `${name} ${venue.edition.year}` : name;
}

/** 列表里的发表信息：`CCS '24`。优先用 venue 缩写；年份取届次年份，
 *  没有届次时退回论文年份，统一成两位（`'24`）——列表里 venue 全名和
 *  「ICML 2024」两种写法混排会让这一列高度不齐、也看不出会议缩写。 */
export function venueShort(venue: VenueRef | null, fallbackYear?: number): string | null {
  if (!venue) return null;
  const year = venue.edition?.year ?? fallbackYear;
  const name = (venue.abbrev ?? venue.fullName).replace(/\s+(19|20)\d{2}\s*$/, "");
  return year ? `${name} '${String(year).slice(-2)}` : name;
}

export function ccfLevel(paper: PaperSummary): string | null {
  return paper.evaluation.ccf?.level ?? null;
}

export function casLevel(paper: PaperSummary): string | null {
  return paper.evaluation.cas?.level ?? null;
}

/** 中科院 Top 期刊标记（列表里与分区一起显示）。 */
export function casTop(paper: PaperSummary): boolean {
  return paper.evaluation.cas?.isTop ?? false;
}

/** 网页条目的展示用域名：去掉 `www.`，解析失败时原样返回。
 *  列表/详情里显示完整 URL 会把布局撑坏，域名才是「这是哪个站」的信息。 */
export function domainOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function bytesLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 全站统一的日期写法：`2026-11-20`。
 *
 * 固定 ISO 形态而非 locale 变体：列表是表格（列宽不能随语言变），而详情 /
 * 导入记录 / 设置里的日期原先用 `Intl.DateTimeFormat("zh-CN")` 输出 `2026/11/20`
 * ——同一个库里两种日期格式、英文界面还带着中文标点。现在只有这一种。
 *
 * 按 UTC 取日：容器是 UTC，浏览器可能是 UTC+8；若按本地时区格式化，
 * SSR 与水合会算出不同的日期（React 文本不匹配）。
 */
export function compactDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function tagLabel(path: string): string {
  return path.replaceAll("/", " › ").replace(":", ": ");
}

export function paperHref(paper: Pick<PaperDetail, "id">): string {
  return `/library/papers/${paper.id}`;
}
