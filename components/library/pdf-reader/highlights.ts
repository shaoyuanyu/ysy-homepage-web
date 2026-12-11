/**
 * 页内搜索高亮：CSS Custom Highlight API。
 *
 * 为什么不用 `<mark>` 包文本节点：文本层的 span 是 pdf.js 量好宽度后绝对定位的，
 * 拆开再包一层会破坏 `--scale-x` 的换算，字就错位了。Highlight API 只在绘制阶段
 * 给 Range 上色，DOM 一个字节都不动。
 *
 * 多个页面共用同一个 highlight 名字（`::highlight()` 只能写字面量），所以这里是
 * 「往全局集合里加 / 删」而不是「整份替换」——某页卸载时只删它自己那几条。
 */

interface HighlightRegistryLike {
  get(name: string): unknown;
  set(name: string, value: unknown): void;
  delete(name: string): void;
}

function registry(): HighlightRegistryLike | null {
  const css = globalThis.CSS as unknown as { highlights?: HighlightRegistryLike } | undefined;
  const ctor = (globalThis as { Highlight?: unknown }).Highlight;
  if (!css?.highlights || typeof ctor !== "function") return null;
  return css.highlights;
}

export const SEARCH_HIGHLIGHT = "pdf-search";
export const SEARCH_HIGHLIGHT_ACTIVE = "pdf-search-active";

const STYLE_ID = "pdf-search-highlight-styles";

/**
 * `::highlight()` 规则不能写进 globals.css：Tailwind v4 的 Lightning CSS 不认识这个
 * 伪元素（`'highlight' is not recognized as a valid pseudo-element`），构建直接失败。
 * 浏览器自己解析没问题，所以第一次真正用高亮时再把样式塞进 <head>。
 */
function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent =
    `::highlight(${SEARCH_HIGHLIGHT}){background-color:rgb(250 204 21/.45)}` +
    `::highlight(${SEARCH_HIGHLIGHT_ACTIVE}){background-color:rgb(249 115 22/.6)}`;
  document.head.append(style);
}

/** 注册一批 Range 到指定 highlight；返回的函数把它们撤销 */
export function registerHighlight(name: string, ranges: Range[]): () => void {
  const store = registry();
  if (!store || ranges.length === 0) return () => {};
  ensureStyles();
  const HighlightCtor = (globalThis as unknown as { Highlight: new () => Set<Range> }).Highlight;
  const existing = store.get(name) as Set<Range> | undefined;
  const highlight = existing ?? new HighlightCtor();
  for (const range of ranges) highlight.add(range);
  if (!existing) store.set(name, highlight);
  return () => {
    for (const range of ranges) highlight.delete(range);
    if (!existing && highlight.size === 0) store.delete(name);
  };
}
