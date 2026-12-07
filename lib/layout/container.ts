/**
 * 站点容器列宽（单一事实来源）。
 *
 * - `CONTAINER`：站内标准列 `max-w-6xl`（1152px），首页 / 论文 / 博客 / 导航 … 都用它。
 * - `CONTAINER_WIDE`：文献库专用。文献库是**表格 + 侧栏**的工作台，1152px 里再切出
 *   224px 侧栏后，表格只剩 ~870px，标题列被压到三行；所以在宽屏上放开到 1760px，
 *   窄屏（<1760）自然等于视口宽度。顶栏在 `/library` 路由下用同一列宽，
 *   保证 logo 与内容左缘对齐（见 components/layout/header-container.tsx）。
 *
 * ⚠ Tailwind 只认静态类名：这两个字符串必须整串字面量写出，不要拼接。
 */
export const CONTAINER = "mx-auto w-full max-w-6xl px-4 sm:px-6";

export const CONTAINER_WIDE = "mx-auto w-full max-w-[1760px] px-4 sm:px-6 2xl:px-8";

/** 路由是否属于文献库（pathname 带 locale 前缀，如 `/zh/library/overview`） */
export function isLibraryPath(pathname: string | null): boolean {
  return !!pathname && /\/library(\/|$)/.test(pathname);
}
