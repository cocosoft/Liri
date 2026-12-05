/**
 * P0-2：项目页启动编排的准入与会话绑定（纯函数）。
 *
 * 锁定方案 §5.2 的两条硬规则：
 * - 列表查询失败必须 fail-closed（不能当成“没有活跃编排”）；
 * - 阶段子任务归并到主链，不单独计数。
 */
import { describe, expect, it } from "vitest";
import {
  assessProjectPdcaGate,
  isRootPdcaTaskId,
  isTerminalProjectPdcaTask,
  resolveProjectPdcaSession,
  selectActiveRootPdcaTasks,
  toOrchestrationSessionTitleSnippet,
  toRootPdcaTaskId,
} from "../projectPdca";

const notTerminal = () => false;
const terminalWhenCompleted = (task: { phase?: string }) =>
  task.phase === "completed" || task.phase === "failed" || task.phase === "abort";

describe("终态判定（phase / status 任一命中）", () => {
  it("phase=execute + status=abort ⇒ 终态", () => {
    expect(
      isTerminalProjectPdcaTask({ phase: "execute", status: "abort" }),
    ).toBe(true);
  });

  it("phase=completed ⇒ 终态（即使 status 缺失）", () => {
    expect(isTerminalProjectPdcaTask({ phase: "completed" })).toBe(true);
  });

  it("phase=execute + status=running ⇒ 非终态", () => {
    expect(
      isTerminalProjectPdcaTask({ phase: "execute", status: "running" }),
    ).toBe(false);
  });
});

describe("独立编排会话标题片段", () => {
  it("折叠空白并保留可读文本", () => {
    expect(toOrchestrationSessionTitleSnippet("  做一个\n记账   工具 ")).toBe(
      "做一个 记账 工具",
    );
  });

  it("超长描述截断并加省略号", () => {
    const snippet = toOrchestrationSessionTitleSnippet("很长的描述".repeat(10));
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.length).toBe(21);
  });

  it("空描述返回空串（由调用方回退文案）", () => {
    expect(toOrchestrationSessionTitleSnippet("   ")).toBe("");
  });
});

describe("主链识别", () => {
  it("主链形如 pdca_<base36>，子阶段带 _<phase> 后缀", () => {
    expect(isRootPdcaTaskId("pdca_abc123")).toBe(true);
    expect(isRootPdcaTaskId("pdca_abc123_plan")).toBe(false);
    expect(isRootPdcaTaskId("other_abc")).toBe(false);
  });

  it("子阶段归并到主链", () => {
    expect(toRootPdcaTaskId("pdca_abc123_plan")).toBe("pdca_abc123");
    expect(toRootPdcaTaskId("pdca_abc123")).toBe("pdca_abc123");
    expect(toRootPdcaTaskId("other_abc")).toBeNull();
  });
});

describe("selectActiveRootPdcaTasks", () => {
  it("同一主链的多个阶段只计一次", () => {
    const active = selectActiveRootPdcaTasks(
      [
        { taskId: "pdca_root1", phase: "plan" },
        { taskId: "pdca_root1_execute", phase: "execute" },
        { taskId: "pdca_root1_review", phase: "review" },
      ],
      notTerminal,
    );
    expect(active).toEqual([{ taskId: "pdca_root1", sessionId: undefined }]);
  });

  it("只有子阶段时也能归并出主链", () => {
    const active = selectActiveRootPdcaTasks(
      [{ taskId: "pdca_root2_execute", phase: "execute", sessionId: "s1" }],
      notTerminal,
    );
    expect(active).toEqual([{ taskId: "pdca_root2", sessionId: "s1" }]);
  });

  it("终态任务不计入活跃", () => {
    const active = selectActiveRootPdcaTasks(
      [{ taskId: "pdca_root3", phase: "completed" }],
      terminalWhenCompleted,
    );
    expect(active).toEqual([]);
  });

  it("只有终态阶段子任务 ⇒ 归并后无活跃", () => {
    const active = selectActiveRootPdcaTasks(
      [
        { taskId: "pdca_root3_plan", phase: "completed" },
        { taskId: "pdca_root3_execute", phase: "failed" },
      ],
      terminalWhenCompleted,
    );
    expect(active).toEqual([]);
  });
});

describe("assessProjectPdcaGate", () => {
  it("查询失败 ⇒ blocked_unknown（fail-closed）", () => {
    expect(
      assessProjectPdcaGate({
        listOk: false,
        tasks: [],
        isTerminal: terminalWhenCompleted,
      }),
    ).toEqual({ kind: "blocked_unknown" });
  });

  it("有进行中主链 ⇒ jump，且返回主链 id", () => {
    expect(
      assessProjectPdcaGate({
        listOk: true,
        tasks: [{ taskId: "pdca_root4_execute", phase: "execute" }],
        isTerminal: terminalWhenCompleted,
      }),
    ).toEqual({
      kind: "jump",
      task: { taskId: "pdca_root4", sessionId: undefined },
    });
  });

  it("只有终态任务 ⇒ allow", () => {
    expect(
      assessProjectPdcaGate({
        listOk: true,
        tasks: [{ taskId: "pdca_root5", phase: "completed" }],
        isTerminal: terminalWhenCompleted,
      }),
    ).toEqual({ kind: "allow" });
  });

  it("只有终态阶段子任务 ⇒ 归并后无活跃 ⇒ allow", () => {
    expect(
      assessProjectPdcaGate({
        listOk: true,
        tasks: [
          { taskId: "pdca_root6_plan", phase: "completed" },
          { taskId: "pdca_root6_execute", phase: "abort" },
        ],
        isTerminal: terminalWhenCompleted,
      }),
    ).toEqual({ kind: "allow" });
  });
});

describe("resolveProjectPdcaSession", () => {
  it("当前会话属于本项目且空闲 ⇒ use", () => {
    expect(
      resolveProjectPdcaSession({
        projectId: "p1",
        currentSessionId: "s1",
        sessions: [
          { id: "s1", projectId: "p1", updatedAt: "2026-01-01T00:00:00Z" },
        ],
        streamingSessionIds: new Set(),
      }),
    ).toEqual({ kind: "use", sessionId: "s1" });
  });

  it("当前会话不属于本项目 ⇒ switch 到最近会话", () => {
    expect(
      resolveProjectPdcaSession({
        projectId: "p1",
        currentSessionId: "foreign",
        sessions: [
          { id: "old", projectId: "p1", updatedAt: "2026-01-01T00:00:00Z" },
          { id: "new", projectId: "p1", updatedAt: "2026-02-01T00:00:00Z" },
        ],
        streamingSessionIds: new Set(),
      }),
    ).toEqual({ kind: "switch", sessionId: "new" });
  });

  it("项目内无会话 ⇒ create", () => {
    expect(
      resolveProjectPdcaSession({
        projectId: "p1",
        currentSessionId: "foreign",
        sessions: [],
        streamingSessionIds: new Set(),
      }),
    ).toEqual({ kind: "create" });
  });

  it("只有其它项目的会话 ⇒ create（绝不绑定到别的项目会话）", () => {
    expect(
      resolveProjectPdcaSession({
        projectId: "p1",
        currentSessionId: "foreign",
        sessions: [
          { id: "foreign", projectId: "other", updatedAt: "2026-02-01T00:00:00Z" },
        ],
        streamingSessionIds: new Set(),
      }),
    ).toEqual({ kind: "create" });
  });

  it("目标会话流式 ⇒ blocked(streaming)", () => {
    expect(
      resolveProjectPdcaSession({
        projectId: "p1",
        currentSessionId: "s1",
        sessions: [{ id: "s1", projectId: "p1" }],
        streamingSessionIds: new Set(["s1"]),
      }),
    ).toEqual({ kind: "denied", reason: "session-streaming" });
  });

  it("后台会话流式不影响目标会话（不使用全局 isStreaming）", () => {
    expect(
      resolveProjectPdcaSession({
        projectId: "p1",
        currentSessionId: "s1",
        sessions: [{ id: "s1", projectId: "p1" }],
        streamingSessionIds: new Set(["background"]),
      }),
    ).toEqual({ kind: "use", sessionId: "s1" });
  });
});
