import { useCallback, useEffect, useRef, useState } from "react";
import { copyTextWithFallback } from "../utils/clipboard";

export interface CopyFeedback {
  id: string;
  ok: boolean;
}

/**
 * 共享复制反馈 hook：调用剪贴板回退工具并维护 1.5s 成功/失败状态，
 * 组件卸载时清理定时器。
 */
export function useCopyFeedback(durationMs = 1500) {
  const [feedback, setFeedback] = useState<CopyFeedback | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const copy = useCallback(
    async (id: string, text: string) => {
      const ok = await copyTextWithFallback(text);
      setFeedback({ id, ok });
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setFeedback(null), durationMs);
    },
    [durationMs],
  );

  return { feedback, copy };
}
