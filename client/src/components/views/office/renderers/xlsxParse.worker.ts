/**
 * xlsx 解析 Worker：在主线程之外解析工作簿并检测不支持对象，
 * 替换/取消/超时由 xlsxParseClient 终止本 Worker。
 */

import {
  parseXlsxWorkbookBundle,
  XlsxParseError,
} from "./xlsxWorkbook";

interface WorkerScope {
  onmessage: ((event: MessageEvent<ArrayBuffer>) => void) | null;
  postMessage: (message: unknown) => void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  try {
    const result = parseXlsxWorkbookBundle(event.data);
    scope.postMessage({ ok: true, ...result });
  } catch (err) {
    // @ignore-catch — Worker 内将解析错误序列化回主线程，由渲染器统一上报
    if (err instanceof XlsxParseError) {
      scope.postMessage({
        ok: false,
        kind: err.kind,
        message: err.message,
      });
    } else {
      scope.postMessage({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
};
