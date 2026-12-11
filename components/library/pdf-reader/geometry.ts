/**
 * 页面几何：把浏览器里的 client 坐标换算回「页面盒」坐标。
 *
 * 旋转是纯 CSS 的（`pageTransform`），画布、文本层、高亮层一起转，所以选区矩形的
 * 换算必须经过逆矩阵——直接用 client 矩形的 left/top 会在 90°/270° 下全错。
 *
 * 页面盒 = 未旋转、未缩放的页面在 scale 下的像素盒（宽 = dims.width * scale）。
 * 批注 rects 用的是它的 0..1 归一化坐标（与 paperdb 的口径一致）。
 */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 归一化到 0..1 的页面矩形（paperdb 批注 rects 的口径） */
export interface PageRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 内层页面盒的 CSS transform：绕左上角旋转后平移回外层盒内。
 * 外层盒的宽高在 90°/270° 时与内层互换（见 PageView）。
 */
export function pageTransform(rotation: number, width: number, height: number): string {
  switch (((rotation % 360) + 360) % 360) {
    case 90:
      return `translate(${height}px, 0) rotate(90deg)`;
    case 180:
      return `translate(${width}px, ${height}px) rotate(180deg)`;
    case 270:
      return `translate(0, ${width}px) rotate(270deg)`;
    default:
      return "none";
  }
}

function inverseMatrix(inner: HTMLElement): DOMMatrix {
  const value = window.getComputedStyle(inner).transform;
  if (!value || value === "none") return new DOMMatrix();
  return new DOMMatrix(value).inverse();
}

/** client 坐标点 → 页面盒内的像素坐标 */
export function clientPointToPage(
  clientX: number,
  clientY: number,
  inner: HTMLElement,
  outer: HTMLElement,
): { x: number; y: number } {
  const origin = outer.getBoundingClientRect();
  const point = inverseMatrix(inner).transformPoint(
    new DOMPoint(clientX - origin.left, clientY - origin.top),
  );
  return { x: point.x, y: point.y };
}

/**
 * client 矩形 → 页面盒内的像素矩形。
 * 旋转是 90° 的整数倍，矩形仍是矩形：把四个角映射回去再取包围盒即可。
 */
export function clientRectToPage(
  rect: DOMRect,
  inner: HTMLElement,
  outer: HTMLElement,
): Box {
  const origin = outer.getBoundingClientRect();
  const inverse = inverseMatrix(inner);
  const xs: number[] = [];
  const ys: number[] = [];
  const corners = [
    [rect.left, rect.top],
    [rect.right, rect.top],
    [rect.right, rect.bottom],
    [rect.left, rect.bottom],
  ];
  for (const [clientX, clientY] of corners) {
    const point = inverse.transformPoint(
      new DOMPoint(clientX - origin.left, clientY - origin.top),
    );
    xs.push(point.x);
    ys.push(point.y);
  }
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { x: left, y: top, w: Math.max(...xs) - left, h: Math.max(...ys) - top };
}

/**
 * 选区矩形 → 批注 rects：夹到页面内、丢掉空行、同行相邻合并、归一化到 0..1。
 *
 * `getClientRects()` 会把一行拆成好几段（每个 span 一段），不合并的话高亮是碎的；
 * 但只合并**相邻**的段——跨栏选区中间隔着空白，硬连成一条会把没选中的字也涂上。
 */
export function selectionToPageRects(
  boxes: Box[],
  pageWidth: number,
  pageHeight: number,
): PageRect[] {
  const clamped = boxes
    .map((box) => {
      const left = Math.max(0, box.x);
      const top = Math.max(0, box.y);
      const right = Math.min(pageWidth, box.x + box.w);
      const bottom = Math.min(pageHeight, box.y + box.h);
      return { x: left, y: top, w: right - left, h: bottom - top };
    })
    .filter((box) => box.w >= 1 && box.h >= 1);

  // 按行分组：垂直方向重叠超过较矮者 60% 算同一行
  const lines: Box[][] = [];
  for (const box of [...clamped].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const line = lines.find((items) => {
      const reference = items[0];
      const overlap =
        Math.min(reference.y + reference.h, box.y + box.h) - Math.max(reference.y, box.y);
      return overlap > Math.min(reference.h, box.h) * 0.6;
    });
    if (line) line.push(box);
    else lines.push([box]);
  }

  const merged: Box[] = [];
  for (const items of lines) {
    const sorted = [...items].sort((a, b) => a.x - b.x);
    let current = sorted[0];
    for (const next of sorted.slice(1)) {
      const gap = next.x - (current.x + current.w);
      if (gap <= 4) {
        const left = Math.min(current.x, next.x);
        const right = Math.max(current.x + current.w, next.x + next.w);
        const top = Math.min(current.y, next.y);
        const bottom = Math.max(current.y + current.h, next.y + next.h);
        current = { x: left, y: top, w: right - left, h: bottom - top };
      } else {
        merged.push(current);
        current = next;
      }
    }
    merged.push(current);
  }

  // 后端单条批注最多 64 个矩形
  return merged.slice(0, 64).map((box) => ({
    x: round(box.x / pageWidth),
    y: round(box.y / pageHeight),
    w: round(box.w / pageWidth),
    h: round(box.h / pageHeight),
  }));
}

function round(value: number): number {
  return Math.min(1, Math.max(0, Math.round(value * 10000) / 10000));
}
