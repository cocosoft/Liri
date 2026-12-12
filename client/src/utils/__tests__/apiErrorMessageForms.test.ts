/**
 * P5 前端一致性：`extractApiErrorMessage` **四形态**解析
 * （`dev_docs/20261212/错误处理统一治理-方案-20261212.md` §4 P5 / §8 P5）。
 *
 * 为什么需要这组用例：后端 P2 已把**本仓产出**的 HTTP 错误统一成
 * `{ error: { code, message, details? } }`，但外部/代理/历史端点仍可能回
 * `{ error: "字符串" }` 或纯文本体。此前实现只认 `error.message`，这些形态会被读成
 * axios 的 `Request failed with status code 400` —— 用户看到状态码而不是真实原因
 * （`INV-EC-O2` 失败如实）。本文件把四种形态与两种兜底逐条钉住。
 */
import { describe, it, expect } from "vitest";
import { extractApiErrorMessage } from "../handleError";

/** 构造一个"axios 风格"的失败响应 */
function apiError(
  data: unknown,
  fallbackMessage = "Request failed with status code 400",
) {
  return {
    message: fallbackMessage,
    response: { status: 400, data },
  };
}

describe("extractApiErrorMessage：四形态 + 兜底", () => {
  it("① 唯一信封 {error:{code,message}} ⇒ 文案带机器码", () => {
    expect(
      extractApiErrorMessage(
        apiError({ error: { code: "plan_not_found", message: "计划不存在" } }),
      ),
    ).toBe("计划不存在 (plan_not_found)");
  });

  it("①-无 code ⇒ 只返回文案（不追加空括号）", () => {
    expect(
      extractApiErrorMessage(apiError({ error: { message: "计划不存在" } })),
    ).toBe("计划不存在");
  });

  it("② {error:'字符串'} ⇒ 直接取该字符串（不得退回状态码文案）", () => {
    expect(
      extractApiErrorMessage(apiError({ error: "后端返回的字符串原因" })),
    ).toBe("后端返回的字符串原因");
  });

  it("③ response.data 本身是字符串 ⇒ 取纯文本体（trim）", () => {
    expect(extractApiErrorMessage(apiError("  gateway says no  \n"))).toBe(
      "gateway says no",
    );
  });

  it("④ {message:'…'} ⇒ 兜底取 data.message", () => {
    expect(
      extractApiErrorMessage(apiError({ message: "结构里的兜底文案" })),
    ).toBe("结构里的兜底文案");
  });

  it("全不命中 ⇒ 退回 error.message（不编造文案）", () => {
    expect(extractApiErrorMessage(apiError({ error: "   " }))).toBe(
      "Request failed with status code 400",
    );
  });

  it("非 HTTP 错误（无 response）⇒ 取 error.message", () => {
    expect(extractApiErrorMessage(new Error("boom"))).toBe("boom");
  });

  it("非 Error 值 ⇒ String(e)（不返回 undefined/空串）", () => {
    expect(extractApiErrorMessage("plain thrown value")).toBe(
      "plain thrown value",
    );
  });
});
