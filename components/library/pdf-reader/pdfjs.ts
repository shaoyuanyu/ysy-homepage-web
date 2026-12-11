import type { PDFDocumentProxy } from "pdfjs-dist";

/**
 * pdf.js 的加载与文本工具。
 *
 * 库本身只能动态 import（顶层会碰 worker / DOM），所以统一从这里取；
 * worker 路径也只在这里设一次。
 */

export type PdfjsModule = typeof import("pdfjs-dist");

let loader: Promise<PdfjsModule> | null = null;

export function loadPdfjs(): Promise<PdfjsModule> {
  loader ??= import("pdfjs-dist").then((pdfjs) => {
    pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
    return pdfjs;
  });
  return loader;
}

export interface PageDims {
  width: number;
  height: number;
}

/**
 * 每页在 scale=1 下的尺寸（已含 PDF 自带的 /Rotate，不含阅读器的旋转）。
 * 连续滚动要先知道每页多大才能摆占位，缩略图与「适合」换算也要它。
 */
export async function loadPageDims(document: PDFDocumentProxy): Promise<PageDims[]> {
  const pages = await Promise.all(
    Array.from({ length: document.numPages }, (_, index) => document.getPage(index + 1)),
  );
  return pages.map((page) => {
    const viewport = page.getViewport({ scale: 1 });
    return { width: viewport.width, height: viewport.height };
  });
}

const textCache = new WeakMap<PDFDocumentProxy, Map<number, Promise<string>>>();

/** 某页的纯文本（按文本项顺序拼接，与渲染出来的文本层 DOM 文本一致） */
export function getPageText(document: PDFDocumentProxy, pageNumber: number): Promise<string> {
  let pages = textCache.get(document);
  if (!pages) {
    pages = new Map();
    textCache.set(document, pages);
  }
  let text = pages.get(pageNumber);
  if (!text) {
    text = document
      .getPage(pageNumber)
      .then((page) => page.getTextContent())
      .then((content) =>
        content.items.map((item) => ("str" in item ? item.str : "")).join(""),
      );
    pages.set(pageNumber, text);
  }
  return text;
}

export interface TextMatch {
  page: number;
  /** 该页内的第几处匹配（从 0 起） */
  ordinal: number;
}

/** 整篇文档里 query 的所有匹配（大小写不敏感），按页序 */
export async function findDocumentMatches(
  document: PDFDocumentProxy,
  query: string,
): Promise<TextMatch[]> {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const texts = await Promise.all(
    Array.from({ length: document.numPages }, (_, index) => getPageText(document, index + 1)),
  );
  const matches: TextMatch[] = [];
  texts.forEach((text, index) => {
    const haystack = text.toLowerCase();
    let from = 0;
    let ordinal = 0;
    for (;;) {
      const at = haystack.indexOf(needle, from);
      if (at === -1) break;
      matches.push({ page: index + 1, ordinal: ordinal++ });
      from = at + needle.length;
    }
  });
  return matches;
}

interface DomTextIndex {
  nodes: Text[];
  starts: number[];
  text: string;
}

/** 把文本层里的文本节点按 DOM 顺序串成一条字符串，并记下每个节点的起点偏移 */
export function indexTextNodes(root: HTMLElement): DomTextIndex {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  let node = walker.nextNode();
  while (node) {
    const current = node as Text;
    nodes.push(current);
    starts.push(text.length);
    text += current.data;
    node = walker.nextNode();
  }
  return { nodes, starts, text };
}

function locate(index: DomTextIndex, offset: number): { node: Text; offset: number } | null {
  for (let position = index.nodes.length - 1; position >= 0; position -= 1) {
    if (index.starts[position] <= offset) {
      return { node: index.nodes[position], offset: offset - index.starts[position] };
    }
  }
  return null;
}

/** 在文本层 DOM 里找出 query 的所有匹配 Range（大小写不敏感） */
export function findDomRanges(index: DomTextIndex, query: string): Range[] {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const haystack = index.text.toLowerCase();
  const ranges: Range[] = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    const start = locate(index, at);
    const end = locate(index, at + needle.length - 1);
    if (start && end) {
      const range = document.createRange();
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset + 1);
      ranges.push(range);
    }
    from = at + needle.length;
  }
  return ranges;
}
