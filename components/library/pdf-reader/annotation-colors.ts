/**
 * 批注配色：paperdb 的五种颜色枚举 → 站内样式。
 *
 * 类名必须整串静态写出（Tailwind 扫描不到模板字符串拼出来的类名）。
 * 颜色名本身不是文案：UI 上只给色块，文字说明走 i18n（`readerColor*`）。
 */

export const ANNOTATION_COLORS = ["yellow", "green", "blue", "pink", "purple"] as const;

export type AnnotationColor = (typeof ANNOTATION_COLORS)[number];

/** 页面上的高亮叠层：半透明**填充**（不是描边——描边会盖住字形） */
export const highlightFill: Record<string, string> = {
  yellow: "bg-amber-400/35",
  green: "bg-emerald-400/30",
  blue: "bg-sky-400/30",
  pink: "bg-pink-400/30",
  purple: "bg-violet-400/30",
};

/** 色块（选区工具条 / 批注编辑里的取色按钮） */
export const swatchClass: Record<string, string> = {
  yellow: "bg-amber-400",
  green: "bg-emerald-400",
  blue: "bg-sky-400",
  pink: "bg-pink-400",
  purple: "bg-violet-400",
};

/** 侧栏批注列表：左侧 2px 色条（卡内不再套底色盒子） */
export const annotationBar: Record<string, string> = {
  yellow: "border-l-amber-400",
  green: "border-l-emerald-400",
  blue: "border-l-sky-400",
  pink: "border-l-pink-400",
  purple: "border-l-violet-400",
};
