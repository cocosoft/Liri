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

describe("resolveFilePathFromResult — 沙箱相对路径补全", () => {
  it("write_project_file 的相对 path 与 sandboxPath 拼成绝对路径", () => {
    expect(
      resolveFilePathFromResult(
        toolCall(
          JSON.stringify({
            path: "output/super-mario-4levels.html",
            sandboxPath: "C:\\Users\\csdnc\\Documents\\LiriProjects\\proj_1",
            size: 1024,
            verified: true,
          }),
        ),
      ),
    ).toBe(
      "C:\\Users\\csdnc\\Documents\\LiriProjects\\proj_1\\output\\super-mario-4levels.html",
    );
  });

  it("已是绝对路径时不被 sandboxPath 二次拼接", () => {
    expect(
      resolveFilePathFromResult(
        toolCall(
          JSON.stringify({
            path: "C:\\tmp\\report.pdf",
            sandboxPath: "D:\\projects\\p1",
          }),
        ),
      ),
    ).toBe("C:\\tmp\\report.pdf");
  });

  it("嵌套 data.sandboxPath + data.path 同样补全", () => {
    expect(
      resolveFilePathFromResult(
        toolCall(
          JSON.stringify({
            success: true,
            data: { path: "report.pptx", sandboxPath: "C:\\projects\\p1" },
          }),
        ),
      ),
    ).toBe("C:\\projects\\p1\\report.pptx");
  });

  it("POSIX 沙箱按 / 拼接", () => {
    expect(
      resolveFilePathFromResult(
        toolCall(
          JSON.stringify({
            path: "output/a.png",
            sandboxPath: "/home/me/projects/p1",
          }),
        ),
      ),
    ).toBe("/home/me/projects/p1/output/a.png");
  });
});
