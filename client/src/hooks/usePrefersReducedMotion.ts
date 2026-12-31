import { useEffect, useState } from "react";

/**
 * 读取并订阅 `prefers-reduced-motion: reduce`。
 * 无 matchMedia 环境（SSR/旧测试环境）返回 false。
 */
export function usePrefersReducedMotion(): boolean {
  const readPreference = (): boolean => {
    if (typeof window === "undefined") return false;
    if (typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  };
  const [reduced, setReduced] = useState(readPreference);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(query.matches);
    setReduced(query.matches);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);

  return reduced;
}
