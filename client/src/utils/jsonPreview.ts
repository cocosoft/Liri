import { handleClientError } from "./handleError";

/** 格式化 JSON 文本用于只读预览；解析失败时记录错误并原样返回源码 */
export function formatJsonContent(content: string): string {
  try {
    return JSON.stringify(JSON.parse(content), null, 2);
  } catch (e) {
    handleClientError(e, {
      module: "utils:jsonPreview",
      action: "parseJson",
    });
    return content;
  }
}
