/**
 * xlsx 预览解析调度：大小前置校验 + Worker 解析（15s 超时/可取消）
 * Worker 不可用时（测试环境等）降级为主线程解析。
 */

import {
  parseXlsxWorkbookBundle,
  XLSX_MAX_CELLS,
  XlsxParseError,
  type XlsxParseErrorKind,
  type XlsxWorkbookBundle,
} from "./xlsxWorkbook";

export { XLSX_MAX_CELLS, XlsxParseError };
export type { XlsxParseErrorKind, XlsxWorkbookBundle };

/** 文件字节上限（16 MiB，对齐 dsh excel.maxBytes） */
export const XLSX_MAX_BYTES = 16 * 1024 * 1024;
/** 解析超时（15 秒，对齐 dsh excel.timeoutMs） */
export const XLSX_PARSE_TIMEOUT_MS = 15_000;

interface WorkerReply {
  ok: boolean;
  sheets?: XlsxWorkbookBundle["sheets"];
  unsupported?: XlsxWorkbookBundle["unsupported"];
  kind?: XlsxParseErrorKind;
  message?: string;
}

/** 文件字节上限校验（读取前先拦截超大文件） */
export function assertXlsxPreviewSize(byteLength: number): void {
  if (byteLength > XLSX_MAX_BYTES) {
    throw new XlsxParseError(
      "too-large",
      `XLSX file exceeds ${XLSX_MAX_BYTES} bytes`,
    );
  }
}

export function parseXlsxForPreview(
  buffer: ArrayBuffer,
  signal?: AbortSignal,
): Promise<XlsxWorkbookBundle> {
  try {
    assertXlsxPreviewSize(buffer.byteLength);
  } catch (err) {
    return Promise.reject(err);
  }

  if (typeof Worker === "undefined") {
    try {
      return Promise.resolve(parseXlsxWorkbookBundle(buffer));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL("./xlsxParse.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    // @ignore-catch — 当前环境不支持 module Worker 时降级主线程解析
    return Promise.resolve().then(() => parseXlsxWorkbookBundle(buffer));
  }

  return new Promise<XlsxWorkbookBundle>((resolve, reject) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    function cleanup() {
      if (timerId) clearTimeout(timerId);
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    }
    function finish(fn: () => void) {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    }
    function onAbort() {
      finish(() => reject(new Error("xlsx parse cancelled")));
    }

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort);
    timerId = setTimeout(() => {
      finish(() =>
        reject(
          new XlsxParseError(
            "timeout",
            `XLSX parsing exceeded ${XLSX_PARSE_TIMEOUT_MS} ms`,
          ),
        ),
      );
    }, XLSX_PARSE_TIMEOUT_MS);

    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      const reply = event.data;
      finish(() => {
        if (reply.ok && reply.sheets && reply.unsupported) {
          resolve({ sheets: reply.sheets, unsupported: reply.unsupported });
        } else if (reply.kind) {
          reject(
            new XlsxParseError(
              reply.kind,
              reply.message ?? "XLSX parse failed",
            ),
          );
        } else {
          reject(new Error(reply.message ?? "XLSX parse failed"));
        }
      });
    };
    worker.onerror = (event) => {
      finish(() => reject(new Error(event.message || "XLSX worker error")));
    };
    try {
      // 传副本并转移，避免 detach 调用方持有的 ArrayBuffer
      const copy = buffer.slice(0);
      worker.postMessage(copy, [copy]);
    } catch (err) {
      finish(() => reject(err));
    }
  });
}
