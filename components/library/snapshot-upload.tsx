"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Loader2, Upload } from "lucide-react";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { uploadSnapshot } from "@/lib/library/client";
import { errorText } from "@/lib/library/errors";

/** 网页快照的补救入口：抓取路径看不到 JavaScript 渲染的内容与登录墙，
 *  但浏览器看得到——把「另存为」的 HTML 传上来补一份快照。
 *  上传成功后服务端会重新抽正文，所以直接 refresh 让详情页拿到新快照。 */
export function SnapshotUpload({ paperId }: { paperId: string }) {
  const t = useTranslations("library");
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const upload = async (file: File) => {
    setBusy(true);
    setError(null);
    setWarnings([]);
    try {
      const result = await uploadSnapshot(paperId, file);
      setWarnings(result.warnings);
      toast.add({ title: t("webUploaded"), type: "success" });
      router.refresh();
    } catch (caught) {
      setError(errorText(caught, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <input
        ref={input}
        type="file"
        accept=".html,.htm,text/html"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void upload(file);
          // 清空 value：同一文件再次选择也要触发 change
          event.target.value = "";
        }}
      />
      <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => input.current?.click()}>
        {busy ? <Loader2 className="animate-spin" /> : <Upload />}
        {busy ? t("webUploading") : t("webUpload")}
      </Button>
      {warnings.length > 0 && (
        <p className="max-w-full text-right text-xs text-muted-foreground">{warnings.join("；")}</p>
      )}
      {error && (
        <p role="alert" className="max-w-full text-right text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
