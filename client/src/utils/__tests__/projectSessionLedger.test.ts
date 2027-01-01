import { describe, expect, it } from "vitest";
import {
  buildProjectSessionLedger,
  selectProjectSessionsByLedger,
} from "../projectSessionLedger";

const sessions = [
  { id: "s1", projectId: "p1", title: "旧会话" },
  { id: "s2", projectId: "p1", title: "新会话" },
  { id: "s3", projectId: "p2", title: "别的项目" },
  { id: "s4", workspaceId: "p1", title: "仅 workspaceId 兜底" },
];

describe("projectSessionLedger", () => {
  it("按账本顺序取会话，并排除不属于该项目的会话", () => {
    const ledger = buildProjectSessionLedger([
      { id: "p1", sessionIds: ["s2", "s1"] },
      { id: "p2", sessionIds: [] },
    ]);
    expect(
      selectProjectSessionsByLedger("p1", ledger, sessions).map((s) => s.id),
    ).toEqual(["s2", "s1", "s4"]);
    expect(
      selectProjectSessionsByLedger("p2", ledger, sessions).map((s) => s.id),
    ).toEqual(["s3"]);
  });

  it("账本缺失时回退 metadata 归属判定", () => {
    expect(
      selectProjectSessionsByLedger("p1", undefined, sessions).map((s) => s.id),
    ).toEqual(["s1", "s2", "s4"]);
  });
});
