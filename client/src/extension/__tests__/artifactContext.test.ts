import { describe, expect, it } from "vitest";

import { buildArtifactContextMessage } from "../artifactContext";

describe("artifactContext（W5）", () => {
  it("构建带截断校验的 artifact.open 事件，空参数返回 null", () => {
    expect(buildArtifactContextMessage("", "")).toBeNull();
    expect(buildArtifactContextMessage(" art-1 ", "/tmp/a.png")).toEqual({
      kind: "liri-host-bridge-event",
      version: 1,
      event: "artifact.open",
      artifactId: "art-1",
      path: "/tmp/a.png",
    });
    expect(
      buildArtifactContextMessage("x".repeat(300), null)?.artifactId,
    ).toHaveLength(200);
  });
});
