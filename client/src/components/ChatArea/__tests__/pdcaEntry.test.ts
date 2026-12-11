// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * N-3（2026-11-06 真机）：PDCA 入口判定的**终态收敛**回归锁。
 *
 * 真机：`PLAN_PARSE_FAILED` 之后浮动栏永久显示「PDCA 编排进行中」——
 * 原 `visible` 只判"有没有最新事件"，终态（complete/fail）同样算命中。
 * 现口径：最新事件是终态 ⇒ 不再算"进行中"。
 *
 * 批次 14（P2-A，2026-11-24）：判据拆成 `active`（进行中）与 `available`（有 PDCA 可看，
 * 含终态）。终态后徽标收起，但抽屉（唯一进度详情来源）仍须可达。
 */
import { describe, expect, it } from "vitest";
import {
  resolvePdcaEntry,
  isTerminalPdcaEvent,
  latestPdcaTerminalAt,
} from "../PdcaActivityStrip";
import type { PdcaLiveEventPayload } from "@/stores/orchestrationStore";

const SID = "session-n3";

function ev(
  type: string,
  extra?: Partial<PdcaLiveEventPayload> & { time?: number },
): PdcaLiveEventPayload {
  return {
    schemaVersion: 1,
    type,
    time: extra?.time ?? 1,
    taskId: "task-n3",
    sessionId: SID,
    data: {},
    ...extra,
  };
}

describe("resolvePdcaEntry — PDCA 入口/进行中判定（N-3）", () => {
  it("进行中的事件 ⇒ active/available 均 true 且带 taskId", () => {
    const started = ev("pdca:auto_launched", { time: 10 });
    expect(resolvePdcaEntry([started], {}, SID)).toEqual({
      active: true,
      available: true,
      taskId: "task-n3",
    });
    const phase = ev("pdca:stage:phase", { time: 20 });
    expect(resolvePdcaEntry([started, phase], {}, SID)).toEqual({
      active: true,
      available: true,
      taskId: "task-n3",
    });
  });

  it("最新是终态（complete / fail）⇒ active=false 但 available=true（抽屉仍可达）", () => {
    const started = ev("pdca:auto_launched", { time: 10 });
    expect(
      resolvePdcaEntry(
        [started, ev("pdca:stage:complete", { time: 30 })],
        {},
        SID,
      ),
    ).toEqual({ active: false, available: true, taskId: "task-n3" });
    expect(
      resolvePdcaEntry([started, ev("pdca:stage:fail", { time: 31 })], {}, SID)
        .active,
    ).toBe(false);
    // 终态后又有新一轮开始 ⇒ 重新算进行中
    expect(
      resolvePdcaEntry(
        [
          started,
          ev("pdca:stage:fail", { time: 31 }),
          ev("pdca:stage:start", { time: 40 }),
        ],
        {},
        SID,
      ).active,
    ).toBe(true);
  });

  it("只认当前会话；无会话 / 无事件 ⇒ 双 false", () => {
    expect(
      resolvePdcaEntry(
        [ev("pdca:auto_launched", { sessionId: "other" })],
        {},
        SID,
      ),
    ).toEqual({ active: false, available: false });
    expect(resolvePdcaEntry([], {}, undefined)).toEqual({
      active: false,
      available: false,
    });
  });

  it("P2-D：无实时事件但消息里有持久化卡片 ⇒ available=true、active=false", () => {
    expect(resolvePdcaEntry([], {}, SID, true)).toEqual({
      active: false,
      available: true,
    });
    // 无卡片则不可看
    expect(resolvePdcaEntry([], {}, SID, false)).toEqual({
      active: false,
      available: false,
    });
  });

  it("终态类型判定（镜像后端 PdcaLiveEvents）", () => {
    expect(isTerminalPdcaEvent(ev("pdca:stage:complete"))).toBe(true);
    expect(isTerminalPdcaEvent(ev("pdca:stage:fail"))).toBe(true);
    expect(isTerminalPdcaEvent(ev("pdca:stage:phase"))).toBe(false);
    expect(isTerminalPdcaEvent(ev("pdca:auto_launched"))).toBe(false);
  });
});

/**
 * 2026-12-11 真机 `session_mxhtsz9ea02caf5fca`：浮动栏永久停在「PDCA 编排进行中」，
 * 而同一屏的消息流里已有落盘的「✅ 编排任务完成 5/5」。
 *
 * 根因：`active` 只看内存实时事件的最新一条；该会话最后一条恰是非终态心跳，
 * 终态只落成了**持久化回执**（`metadata.taskType === 'pdca-final'`）。
 * 现口径：更晚落盘的终态回执 ⇒ 本轮已结束（事件是残留心跳），但仍 `available=true`。
 */
describe("resolvePdcaEntry — 持久化终态回执收口（2026-12-11）", () => {
  it("终态回执晚于最新实时事件 ⇒ active=false（徽标不得再说'进行中'）", () => {
    const stale = ev("pdca:stage:phase", { time: 20 });
    expect(resolvePdcaEntry([stale], {}, SID, true, 30)).toEqual({
      active: false,
      available: true,
      taskId: "task-n3",
    });
  });

  it("终态回执早于最新实时事件 ⇒ 新一轮仍在进行（不得被旧回执压掉）", () => {
    const running = ev("pdca:stage:phase", { time: 40 });
    expect(resolvePdcaEntry([running], {}, SID, true, 30).active).toBe(true);
  });

  it("latestPdcaTerminalAt：只认结构化 taskType，取最大时间戳", () => {
    expect(
      latestPdcaTerminalAt([
        { timestamp: 10, metadata: { taskType: "pdca-progress" } },
        { timestamp: 20, metadata: { taskType: "pdca-final" } },
        { timestamp: 30, metadata: { taskType: "pdca-final" } },
        { timestamp: 40, metadata: {} },
      ]),
    ).toBe(30);
    expect(latestPdcaTerminalAt([])).toBeUndefined();
    expect(
      latestPdcaTerminalAt([
        { timestamp: 1, metadata: { taskType: "pdca-mode" } },
      ]),
    ).toBeUndefined();
  });

  /**
   * S3（2026-12-11）：回执上的 `pdcaTerminal.status` 是终态的**结构化判据**。
   * `paused`（等审批）后续会从同一 callSeq 续跑 ⇒ 不得据此判"本轮已结束"。
   */
  it("latestPdcaTerminalAt：paused 回执不算终态，completed 才算", () => {
    expect(
      latestPdcaTerminalAt([
        {
          timestamp: 10,
          metadata: {
            taskType: "pdca-final",
            pdcaTerminal: { status: "paused" },
          },
        },
      ]),
    ).toBeUndefined();

    expect(
      latestPdcaTerminalAt([
        {
          timestamp: 10,
          metadata: {
            taskType: "pdca-final",
            pdcaTerminal: { status: "paused" },
          },
        },
        {
          timestamp: 20,
          metadata: {
            taskType: "pdca-final",
            pdcaTerminal: { status: "completed", completedSteps: 5 },
          },
        },
      ]),
    ).toBe(20);
  });
});
