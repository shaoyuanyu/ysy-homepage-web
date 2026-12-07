export type PaperKind =
  | "journal"
  | "conference"
  | "preprint"
  | "book"
  | "book_chapter"
  | "thesis"
  | "tech_report"
  | "dataset"
  /** 独立网页（博客/文档/新闻），与论文平级，靠 HTML 快照存档 */
  | "web"
  | "other";

export type ReadingStatus = "unread" | "queued" | "reading" | "read" | "skimmed";

/** 论文归属（paperdb `PaperOwnership`）：本人论文 / 同组论文。null = 未标记。 */
export type PaperOwnership = "self" | "group";

export interface VenueRef {
  id: string;
  kind: string;
  abbrev: string | null;
  fullName: string;
  edition: { id: string; year: number; track: string; ordinal: number | null } | null;
  ccfField: string | null;
  ccfFieldKey: string | null;
}

export interface CcfEvaluation {
  level: string;
  field: string;
  fieldKey: string | null;
  datasetVersion: string;
  fallback: boolean;
}

export interface CasMinorField {
  fieldName: string;
  fieldNameEn: string | null;
  level: string;
  /** 小类内排名 / 小类总数（如 1/143）——比「1 区」信息量大得多 */
  rank: number | null;
  total: number | null;
}

export interface CasEvaluation {
  level: string;
  isTop: boolean;
  datasetVersion: string;
  fallback: boolean;
  majorField: string;
  majorFieldEn: string | null;
  minorFields: CasMinorField[];
}

export interface Evaluation {
  ccf: CcfEvaluation | null;
  cas: CasEvaluation | null;
}

export interface PaperAuthor {
  id: string;
  displayName: string;
  familyName: string | null;
  givenName: string | null;
  position: number;
  isCorresponding: boolean;
  equalContribution: boolean;
  affiliation: string | null;
  orcid: string | null;
  isMe: boolean;
}

export interface PaperState {
  status: ReadingStatus;
  priority: number;
  rating: number | null;
  progressPage: number | null;
  starred: boolean;
  archived: boolean;
  /** 手动归属标记；null 表示未标记（不按作者自动推断） */
  ownership: PaperOwnership | null;
}

export interface PaperCounts {
  pdfFiles: number;
  /** kind=web 的 HTML 快照数；论文条目恒为 0 */
  webSnapshots: number;
  annotations: number;
  citedBy: number;
  /** 主 PDF 的总页数（后端 `counts.pageCount`）；没有 PDF 或页数未知时为 null。
   *  列表行用它把阅读进度写成「12/30 页」并画进度弧。 */
  pageCount: number | null;
}

export interface PaperSummary {
  id: string;
  kind: PaperKind;
  title: string;
  citekey: string;
  year: number;
  venue: VenueRef | null;
  evaluation: Evaluation;
  authors: PaperAuthor[];
  authorCount: number;
  state: PaperState;
  counts: PaperCounts;
  tags: string[];
  collections: string[];
  /** 调研工作区暂存：默认不出现在文献库列表里 */
  staged?: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface PaperDetail extends PaperSummary {
  abstract: string | null;
  publicationDate: string | null;
  volume: string | null;
  issue: string | null;
  pages: string | null;
  institution: string | null;
  language: string;
  authorKeywords: string[];
  userLockedFields: string[];
  urls: Record<string, unknown>;
  identifiers: { id: string; scheme: string; value: string; isPrimary: boolean }[];
}

export interface PaperPage {
  items: PaperSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface CollectionNode {
  id: string;
  parentId: string | null;
  name: string;
  slug: string | null;
  description: string | null;
  position: number;
  paperCount: number;
  totalCount: number;
  children: CollectionNode[];
}

export interface TagNode {
  id: string;
  path: string;
  namespace: string;
  name: string;
  parentId: string | null;
  color: string | null;
  description: string | null;
  paperCount: number;
  children: TagNode[];
}

export interface SavedView {
  id: string;
  name: string;
  description: string | null;
  filter: Record<string, unknown>;
  sort: { field?: string; direction?: string }[];
  columns: string[];
  viewMode: string;
  isPinned: boolean;
  position: number;
  count: number;
  createdAt: string;
  updatedAt: string;
}

export interface Project {
  id: string;
  name: string;
  description: string | null;
  citekeyTemplate: string | null;
  exportIncludeAbstract: boolean;
  collectionIds: string[];
  paperIds: string[];
  paperCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PdfFile {
  id: string;
  paperId: string;
  isPrimary: boolean;
  byteSize: number;
  pageCount: number | null;
  mime: string;
  originalFilename: string | null;
  textStatus: "pending" | "extracted" | "ocr_needed" | "failed";
  textLanguage: string | null;
  createdAt: string;
}

/** kind=web 的 HTML 快照：`pdf_file` 的镜像。原始 HTML 是存档本体，
 *  正文抽取结果（`textStatus` / `charCount`）供阅读与全文检索使用。
 *  ⚠ `empty` 表示 HTML 解析成功但没有可读正文（JS 渲染壳或登录墙），
 *  快照本身仍是有效存档——不要当成失败。 */
export type SnapshotTextStatus = "pending" | "extracted" | "empty" | "failed";

export interface WebSnapshot {
  id: string;
  paperId: string;
  /** 导入时请求的 URL */
  url: string;
  /** 实际落地的 URL（重定向 / canonical），正文与下载都以它为准 */
  finalUrl: string | null;
  title: string | null;
  description: string | null;
  siteName: string | null;
  httpStatus: number | null;
  contentType: string | null;
  byteSize: number;
  mime: string;
  originalFilename: string | null;
  textStatus: SnapshotTextStatus;
  textLanguage: string | null;
  charCount: number;
  isPrimary: boolean;
  fetchedAt: string | null;
  createdAt: string;
}

/** `GET /snapshots/{id}/text`：按字符窗口切的正文，`nextOffset` 用于续读。 */
export interface WebSnapshotText {
  snapshotId: string;
  textStatus: SnapshotTextStatus;
  url: string;
  title: string | null;
  charCount: number;
  text: string;
  truncated: boolean;
  nextOffset: number | null;
}

export interface Annotation {
  id: string;
  paperId: string;
  pdfFileId: string;
  kind: string;
  page: number;
  rects: { x: number; y: number; w: number; h: number }[];
  quote: string;
  prefix: string | null;
  suffix: string | null;
  comment: string | null;
  color: string;
  anchorStatus: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImportCreated {
  importId: string;
  jobId: string;
  status: string;
  items: number;
}

export interface ImportItem {
  id: string;
  ordinal: number;
  rawInput: string;
  status: string;
  paperId: string | null;
  error: string | null;
  attempts: number;
}

export interface ImportJob {
  id: string;
  kind: string;
  status: string;
  stats: Record<string, number>;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  errorSummary: string | null;
}

export interface ImportPage {
  items: ImportJob[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface Job {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface Meta {
  version: string;
  datasets: {
    scheme: string;
    version: string;
    label: string;
    sourceUrl: string | null;
    checksum: string;
    importedAt: string;
    isCurrent: boolean;
    validFrom: number | null;
    validTo: number | null;
  }[];
  counts: Record<string, number>;
  venues: Record<string, number>;
  storage: { backend: string; bytesUsed: number; files: number; blobs: number };
  jobs: Record<string, number>;
}

/**
 * `GET /v1/library/stats`：全库概览。
 *
 * ⚠ `byStatus` **只包含计数非 0 的状态**（后端 group by 的自然结果），
 * 读的时候一律 `?? 0`，不要假设五个键都在。
 * ⚠ 除 `staged` 外，所有计数都只统计已入库（`staged=false`）的论文。
 */
export interface LibraryStats {
  papers: number;
  staged: number;
  withPdf: number;
  textIndexed: number;
  webPages: number;
  snapshots: number;
  byStatus: Partial<Record<ReadingStatus, number>>;
  byOwnership: Record<"self" | "group" | "none", number>;
  collections: number;
  tags: number;
  projects: number;
  workspaces: number;
}

export interface SearchHit {
  paperId: string;
  paperTitle: string;
  /** 命中来自 PDF 页还是网页快照正文；`page` 只有 PDF 有 */
  source: "pdf" | "web";
  fileId: string | null;
  snapshotId: string | null;
  page: number | null;
  url: string | null;
  snippet: string;
}

export interface FulltextSearch {
  query: string;
  hits: SearchHit[];
  hasMore: boolean;
}

export interface ApiProblem {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
}


export interface Token {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface TokenCreated extends Token {
  token: string;
}

export interface ExportToken {
  id: string;
  name: string;
  prefix: string;
  scopeType: string;
  scopeId: string | null;
  includeAbstract: boolean;
  createdAt: string;
  lastAccessedAt: string | null;
  accessCount: number;
  revokedAt: string | null;
}

export interface ExportTokenCreated {
  id: string;
  name: string;
  prefix: string;
  scopeType: string;
  scopeId: string | null;
  url: string;
  createdAt: string;
}


export interface CitationPaper {
  id: string;
  title: string;
  year: number;
  citekey: string;
}

export interface ExternalWork {
  id: string;
  title: string;
  year: number | null;
  doi: string | null;
  openalexId: string | null;
  citedByCount: number | null;
  resolvedPaperId: string | null;
}

export interface CitationItem {
  inLibrary: boolean;
  paper: CitationPaper | null;
  external: ExternalWork | null;
  source: string;
}

export interface CitationPage {
  items: CitationItem[];
  hasMore: boolean;
}


export interface PdfImportCreated {
  paperId: string;
  fileId: string;
  jobId: string | null;
  created: boolean;
  title: string;
  warnings: string[];
}

/** `POST /imports/web`：抓取网页并留档，`created=false` 表示命中了已有条目。
 *  Web 导入不是后台 job，直接返回结果，不走导入历史。 */
export interface WebImportCreated {
  paperId: string;
  snapshotId: string | null;
  created: boolean;
  title: string;
  url: string;
  finalUrl: string | null;
  textStatus: SnapshotTextStatus | null;
  charCount: number;
  warnings: string[];
}

/** `POST /papers/{ref}/snapshots`：上传浏览器另存的 HTML（JS 渲染页的补救路径）。 */
export interface WebSnapshotUploadCreated {
  snapshot: WebSnapshot;
  warnings: string[];
}


export interface ResearchWorkspace {
  id: string;
  name: string;
  description: string | null;
  paperCount: number;
  pendingCount: number;
  createdAt: string;
  closedAt: string | null;
}

export interface ResearchWorkspacePaper {
  paperId: string;
  citekey: string;
  title: string;
  year: number;
  kind: PaperKind;
  promoted: boolean;
  note: string | null;
  /** 附件与正文抽取状态：工作区里「这篇能不能读」的一眼判据 */
  pdfCount: number;
  textStatus: PdfFile["textStatus"] | null;
}

export interface ResearchWorkspaceDetail extends ResearchWorkspace {
  papers: ResearchWorkspacePaper[];
}

export interface DuplicateCandidate {
  paper: PaperSummary;
  score: number;
  reasons: string[];
}
