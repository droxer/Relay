import { useEffect, useRef, useState } from "react";
import { copyText } from "../lib/clipboard";

export function useCopyFeedback(duration = 1400) {
  const [feedback, setFeedback] = useState<{ field: string } | null>(null);
  const attempt = useRef(0);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), duration);
    return () => window.clearTimeout(timer);
  }, [duration, feedback]);

  async function copy(field: string, value: string) {
    const current = ++attempt.current;
    try {
      await copyText(value);
      if (current === attempt.current) setFeedback({ field });
    } catch {
      if (current === attempt.current) setFeedback(null);
    }
  }

  return { copiedField: feedback?.field ?? null, copy };
}
