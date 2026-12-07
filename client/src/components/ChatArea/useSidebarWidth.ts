/**
 * 会话侧栏宽度（2026-12-07，方案 P2-2）
 *
 * 侧栏固定 240px 时长标题与状态徽标争抢空间，且不同用户屏幕宽度差异大。
 * 这里提供可拖拽宽度（220–320px）并持久化偏好；窄屏折叠逻辑仍由
 * `useSidebarCollapse` 负责，两者互不覆盖。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

export const SIDEBAR_WIDTH_KEY = "liri-sidebar-width-v1";
export const SIDEBAR_WIDTH_MIN = 220;
export const SIDEBAR_WIDTH_MAX = 320;
export const SIDEBAR_WIDTH_DEFAULT = 240;

/** 宽度钳制：非法值回默认，越界取边界 */
export function clampSidebarWidth(px: number): number {
  if (!Number.isFinite(px)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.min(
    SIDEBAR_WIDTH_MAX,
    Math.max(SIDEBAR_WIDTH_MIN, Math.round(px)),
  );
}

/** 读持久化宽度（缺失/非法值回默认） */
export function readSidebarWidth(
  storage: Pick<Storage, "getItem">,
  key: string = SIDEBAR_WIDTH_KEY,
): number {
  const raw = storage.getItem(key);
  if (raw === null) return SIDEBAR_WIDTH_DEFAULT;
  return clampSidebarWidth(Number(raw));
}

export interface UseSidebarWidthOptions {
  /** 注入点（测试用）；缺省 `window.localStorage` */
  storage?: Pick<Storage, "getItem" | "setItem">;
}

export function useSidebarWidth(opts: UseSidebarWidthOptions = {}): {
  width: number;
  startResize: (e: ReactPointerEvent<HTMLElement>) => void;
} {
  const storage = opts.storage ?? window.localStorage;
  const [width, setWidth] = useState(() => readSidebarWidth(storage));
  const widthRef = useRef(width);
  const cleanupRef = useRef<(() => void) | null>(null);

  const startResize = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = widthRef.current;

      const onMove = (ev: PointerEvent) => {
        const next = clampSidebarWidth(startWidth + (ev.clientX - startX));
        widthRef.current = next;
        setWidth(next);
      };
      const onUp = () => {
        storage.setItem(SIDEBAR_WIDTH_KEY, String(widthRef.current));
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        cleanupRef.current = null;
      };

      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      cleanupRef.current = onUp;
    },
    [storage],
  );

  // 组件卸载（如切换到非聊天页）时清理在途拖拽
  useEffect(() => () => cleanupRef.current?.(), []);

  return { width, startResize };
}
