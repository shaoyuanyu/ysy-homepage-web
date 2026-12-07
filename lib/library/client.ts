"use client";

import type { ApiProblem } from "@/lib/library/types";

export class LibraryApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "LibraryApiError";
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/library${path}`, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init?.body && !(init.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    const problem = (await response.json().catch(() => ({}))) as ApiProblem;
    throw new LibraryApiError(
      problem.detail ?? problem.title ?? `HTTP ${response.status}`,
      response.status,
      problem.code,
    );
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function libraryApi<T>(path: string, init?: RequestInit): Promise<T> {
  return request<T>(path, init);
}

export function postJson<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, { method: "POST", body: JSON.stringify(body) });
}

export function patchJson<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, { method: "PATCH", body: JSON.stringify(body) });
}

export function deleteJson<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: "DELETE",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function uploadPdf(paperId: string, file: File): Promise<{ file: { id: string }; jobId: string | null }> {
  const form = new FormData();
  form.append("file", file);
  return request(`/papers/${paperId}/files`, { method: "POST", body: form });
}

export async function waitForJob(
  jobId: string,
  { intervalMs = 900, timeoutMs = 60_000 }: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<{ id: string; status: string; lastError: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await request<{ id: string; status: string; lastError: string | null }>(
      `/jobs/${jobId}`,
    );
    if (job.status === "succeeded" || job.status === "failed" || job.status === "dead") {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  // 408 由 errorText 归类成 library.error_timeout；这里不写死任何语言的文案
  throw new LibraryApiError("timeout", 408, "timeout");
}


export function importPdf(file: File): Promise<import("@/lib/library/types").PdfImportCreated> {
  const form = new FormData();
  form.append("file", file);
  return request("/imports/pdf", { method: "POST", body: form });
}

/** 抓取一个独立网页（kind=web）并留档 HTML；`refresh` 会重新抓取已有页面。 */
export function importWebPage(input: {
  url: string;
  title?: string;
  refresh?: boolean;
}): Promise<import("@/lib/library/types").WebImportCreated> {
  return postJson("/imports/web", {
    url: input.url,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    refresh: Boolean(input.refresh),
  });
}

/** 上传浏览器另存的 HTML 作为快照（JS 渲染页 / 登录墙的补救路径）。 */
export function uploadSnapshot(
  paperId: string,
  file: File,
  url?: string,
): Promise<import("@/lib/library/types").WebSnapshotUploadCreated> {
  const form = new FormData();
  form.append("file", file);
  if (url?.trim()) form.append("url", url.trim());
  return request(`/papers/${paperId}/snapshots`, { method: "POST", body: form });
}
