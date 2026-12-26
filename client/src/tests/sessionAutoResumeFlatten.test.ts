import { describe, expect, it } from "vitest";
import { flattenSession } from "../services/sessionFlatten";
import type { Session } from "../types";

const baseSession = (metadata: Record<string, unknown>): Session =>
  ({
    id: "s1",
    title: "t",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    metadata,
  }) as unknown as Session;

describe("flattenSession autoResumeMode", () => {
  it("展平合法值，缺省与脏值不注入", () => {
    expect(flattenSession(baseSession({ autoResumeMode: "ask" })).autoResumeMode).toBe(
      "ask",
    );
    expect(flattenSession(baseSession({ autoResumeMode: "off" })).autoResumeMode).toBe(
      "off",
    );
    expect(flattenSession(baseSession({ autoResumeMode: "bad" })).autoResumeMode).toBe(
      undefined,
    );
    expect(flattenSession(baseSession({})).autoResumeMode).toBeUndefined();
  });
});
