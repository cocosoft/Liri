/**
 * #2748：页面刷新 / SSE 断线重连后自动接入后台运行流的**宿主接线**回归锁。
 *
 * 根因：自动 attach 原先只在 `switchChatSession` 中调用；应用启动/页面重载/SSE 重连后
 * 只显示需要手动点的「接入」按钮，30s 宽限期满服务端即中止本轮（system_aborted）⇒ 会话中断。
 *
 * 为什么用源码扫描：`ChatArea` 依赖 10+ 个 store / 路由 / 主题上下文，渲染成本与脆弱度都高；
 * 本仓已有同类手法（`dailyLimitNoticeWiring.test.ts`）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const chatAreaSrc = readFileSync(
  resolve(__dirname, "../ChatArea.tsx"),
  "utf-8",
);
const sseHookSrc = readFileSync(
  resolve(__dirname, "../../../hooks/useNotificationSSE.ts"),
  "utf-8",
);

describe("#2748 ChatArea：自动接入后台运行流", () => {
  it("只在「可接入且本页未在流式」时触发（remoteStreaming && attachable && !isStreaming）", () => {
    expect(chatAreaSrc).toContain("wait?.remoteStreaming");
    expect(chatAreaSrc).toContain("wait?.attachable");
    expect(chatAreaSrc).toMatch(
      /!isStreaming\s*&&\s*!!wait\?\.remoteStreaming/,
    );
  });

  it("调用 attachSessionStream，且有界重试（避免 404/失败热循环）", () => {
    expect(chatAreaSrc).toContain("const attachSessionStream = useChatStore");
    expect(chatAreaSrc).toMatch(/void attachSessionStream\(sid\)/);
    expect(chatAreaSrc).toContain("const AUTO_ATTACH_MAX_ATTEMPTS = 2");
    expect(chatAreaSrc).toMatch(
      /if \(state\.attempts >= AUTO_ATTACH_MAX_ATTEMPTS\) return;/,
    );
    expect(chatAreaSrc).toContain("state.attempts = attempt + 1");
  });

  it("触发前二次确认未在流式（等待期间用户可能已发起新流）", () => {
    expect(chatAreaSrc).toMatch(
      /if \(selectIsSessionStreaming\(useChatStore\.getState\(\), sid\)\) return;/,
    );
  });

  it("切换会话进行中不自动 attach（防旧会话 detach 后立刻被重新接入，抵消 30s 宽限）", () => {
    expect(chatAreaSrc).toContain("const switching = useRootStore");
    expect(chatAreaSrc).toMatch(/!switching/);
    expect(chatAreaSrc).toMatch(/^\s*switching,$/m);
  });
});

describe("#2748 useNotificationSSE：SSE 重连后立即重拉运行态", () => {
  it("connection:open 回调递增 runtimeProbeNonce（驱动 useWaitState 重拉 /streaming）", () => {
    const start = sseHookSrc.indexOf("const onConnectionOpen");
    expect(start).toBeGreaterThan(-1);
    const body = sseHookSrc.slice(start, start + 600);
    expect(body).toContain("nudgeRuntimeProbe()");
    expect(body).toContain("useChatStore.getState()");
  });
});

describe("#2748 visibility 恢复：回到前台立即重拉运行态", () => {
  it("ChatArea 监听 visibilitychange 并在 visible 时 nudgeRuntimeProbe", () => {
    const start = chatAreaSrc.indexOf("visibilitychange");
    expect(start).toBeGreaterThan(-1);
    const around = chatAreaSrc.slice(Math.max(0, start - 300), start + 300);
    expect(around).toContain("nudgeRuntimeProbe");
    expect(around).toMatch(/visibilityState\s*===\s*["']visible["']/);
  });
});
