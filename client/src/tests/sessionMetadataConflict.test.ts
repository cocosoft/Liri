import { describe, expect, it } from "vitest";
import {
  isSessionMetadataConflictError,
  SESSION_METADATA_CONFLICT_CODE,
  SessionMetadataConflictError,
} from "../utils/sessionMetadataConflict";

describe("会话元数据冲突错误识别", () => {
  it("识别结构化 conflict code 与实例", () => {
    const err = new SessionMetadataConflictError("conflict", 3);
    expect(isSessionMetadataConflictError(err)).toBe(true);
    expect(err.code).toBe(SESSION_METADATA_CONFLICT_CODE);
    expect(err.currentRevision).toBe(3);
    expect(
      isSessionMetadataConflictError({
        code: SESSION_METADATA_CONFLICT_CODE,
      }),
    ).toBe(true);
    expect(isSessionMetadataConflictError(new Error("other"))).toBe(false);
  });
});
