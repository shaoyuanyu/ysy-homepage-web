/**
 * 后端错误 → 本地化文案。
 *
 * paperdb 的 problem+json 是英文（`detail` / `title`），直接抛给用户既不本地化、
 * 也把内部实现细节暴露出来。这里只按 **状态码** 归类，映射到 `library.error_*`
 * 文案；原始英文只在页面级错误卡里以小号等宽字附上（便于排查），不在 toast /
 * 行内提示里出现。
 *
 * ⚠ 故意不 import `LibraryApiError` / `PaperdbError`：这个模块同时被客户端组件
 * 与服务端组件引用，import 任何一个都会把另一侧的边界（`server-only` /
 * `"use client"`）拖进来。改成结构化取 `status`。
 */

export type ErrorTranslator = (key: string) => string;

/** 取 HTTP 状态码（两类错误对象都有 `status`）。 */
export function errorStatus(caught: unknown): number | null {
  const status = (caught as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : null;
}

/** 状态码 → `library.error_*` 文案键。 */
export function errorKey(caught: unknown): string {
  const status = errorStatus(caught);
  if (status === 401) return "error_unauthorized";
  if (status === 403) return "error_forbidden";
  if (status === 404) return "error_notFound";
  if (status === 409) return "error_conflict";
  if (status === 422 || status === 400) return "error_invalid";
  if (status === 502 || status === 503 || status === 504) return "error_unreachable";
  if (status === 408) return "error_timeout";
  return "error_generic";
}

/** 给用户看的一句话（本地化）。 */
export function errorText(caught: unknown, t: ErrorTranslator): string {
  return t(errorKey(caught));
}

/**
 * 页面级错误卡里附带的「后端原文」。
 *
 * 连接层的噪音（`fetch failed` / `ECONNREFUSED` / 超时）对用户没有意义，返回
 * null；其余返回原始 message，由调用方决定是否展示。
 */
export function errorDetail(caught: unknown): string | null {
  const message =
    typeof caught === "string" ? caught : caught instanceof Error ? caught.message : null;
  if (!message) return null;
  if (/fetch failed|failed to fetch|ECONNREFUSED|ENOTFOUND|aborted|timed out|unreachable/i.test(message)) {
    return null;
  }
  return message;
}
