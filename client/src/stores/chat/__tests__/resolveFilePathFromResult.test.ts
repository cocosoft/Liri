/**
 * 2026-12-02：工具结果落盘为字符串（含截断）⇒ 会话文件列表也必须先归一再读路径。
 * 此前只处理对象结果，`doc_generate` 等 `result.filePath` 永远读不到。
 */
import { describe, expect, it } from "vitest";
import { resolveFilePathFromResult } from "../chat-file.slice";
import type { ToolCall } from "@/types";

function toolCall(
  result: unknown,
  args: Record<string, unknown> = {},
): ToolCall {
  return { id: "call_file_1", name: "doc_generate", arguments: args, result };
}

describe("resolveFilePathFromResult — 字符串结果归一", () => {
  it("字符串 JSON 的 result.filePath 可被读取", () => {
    expect(
      resolveFilePathFromResult(
        toolCall('{"filePath":"C:\\\\tmp\\\\report.docx"}'),
      ),
    ).toBe("C:\\tmp\\report.docx");
  });

  it("嵌套 data.filePath 同样可读", () => {
    expect(
      resolveFilePathFromResult(
        toolCall('{"success":true,"data":{"filePath":"C:\\\\tmp\\\\a.md"}}'),
      ),
    ).toBe("C:\\tmp\\a.md");
  });

  it("outputPath（图片/画布产物）也可读", () => {
    expect(
      resolveFilePathFromResult(
        toolCall('{"action":"crop","outputPath":"E:\\\\PY\\\\output\\\\a.png"}'),
      ),
    ).toBe("E:\\PY\\output\\a.png");
    expect(
      resolveFilePathFromResult(
        toolCall("完成", { outputPath: "E:\\PY\\output\\b.png" }),
      ),
    ).toBe("E:\\PY\\output\\b.png");
  });

  it("非 JSON 结果回落到 arguments 路径", () => {
    expect(
      resolveFilePathFromResult(
        toolCall("已完成", { file_path: "C:\\tmp\\input.txt" }),
      ),
    ).toBe("C:\\tmp\\input.txt");
  });
});
