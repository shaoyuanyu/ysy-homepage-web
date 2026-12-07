"use client";

import { useEffect } from "react";
import { CloudOff } from "lucide-react";
import { useTranslations } from "next-intl";

import { LibraryError } from "@/components/library/primitives";
import { buttonVariants } from "@/components/ui/button";
import { errorDetail } from "@/lib/library/errors";

/**
 * 文献库子树的错误边界。
 *
 * 服务端渲染抛出的异常（后端 500、渲染期 bug）此前会直接变成整页白屏或
 * Next 的默认英文错误页。这里统一成站内风格的中性错误卡 + 重试。
 */
export default function LibraryErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const t = useTranslations("library");
  useEffect(() => {
    console.error("[library] render error", error);
  }, [error]);

  return (
    <LibraryError
      icon={<CloudOff />}
      title={t("pageErrorTitle")}
      description={t("pageErrorHint")}
      detail={errorDetail(error)}
      action={
        <button
          type="button"
          data-slot="button"
          onClick={reset}
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          {t("retry")}
        </button>
      }
    />
  );
}
