/**
 * attach 失败状态映射（2026-11-18，Spec `.trae/specs/stream-attach.md` §4.3）
 *
 * 只按 HTTP 状态码映射（CS02）：不解析响应文案，也不把 500/网络错误误判为
 * "本轮已结束"。
 */
import { describe, expect, it } from "vitest";

import { attachFailureForStatus, parseAttachErrorBody } from "../attachFailure";

describe("attachFailureForStatus", () => {
  it("404 ⇒ no_active_run", () => {
    expect(attachFailureForStatus(404)).toBe("no_active_run");
  });

  it("409 ⇒ cursor_gap（游标越界/本轮已更换）", () => {
    expect(attachFailureForStatus(409)).toBe("cursor_gap");
  });

  it("409 + run_mismatch 响应体 ⇒ run_mismatch（不再压扁成 cursor_gap）", () => {
    const body = JSON.stringify({
      error: { code: "run_mismatch", runId: "run-2", nextSeq: 9 },
    });
    expect(attachFailureForStatus(409, body)).toBe("run_mismatch");
    expect(parseAttachErrorBody(body)).toEqual({
      code: "run_mismatch",
      runId: "run-2",
      oldestSeq: undefined,
      nextSeq: 9,
    });
  });

  it("409 + cursor_gap 响应体 ⇒ 保留 oldestSeq/nextSeq 游标", () => {
    const body = JSON.stringify({
      error: { code: "cursor_gap", runId: "run-2", oldestSeq: 3, nextSeq: 12 },
    });
    expect(attachFailureForStatus(409, body)).toBe("cursor_gap");
    expect(parseAttachErrorBody(body)).toEqual({
      code: "cursor_gap",
      runId: "run-2",
      oldestSeq: 3,
      nextSeq: 12,
    });
  });

  it("429 ⇒ too_many_attachments", () => {
    expect(attachFailureForStatus(429)).toBe("too_many_attachments");
  });

  it("其他状态与缺失状态 ⇒ null（按普通请求失败处理）", () => {
    expect(attachFailureForStatus(500)).toBeNull();
    expect(attachFailureForStatus(400)).toBeNull();
    expect(attachFailureForStatus(undefined)).toBeNull();
    // 非 JSON 响应体不抛错，退回按状态码判定
    expect(attachFailureForStatus(409, "<html>oops</html>")).toBe("cursor_gap");
  });
});
