/**
 * 回复设置（详略 / 快速模式）的前端暴露面（2026-10-22）
 *
 * 背景：`/effort`、`/fast` 的后端链路已补齐（会话 metadata.effortLevel → system prompt 注入；
 * 全局 fastMode → `resolveSmartModel` 分流 quick），但 GUI 用户没有可点的入口。
 *
 * 本片把两者接进输入区，并锁住三条契约：
 *  ① 写路径**复用命令实现**（`effort <level>` / `fast on|off`），不另造一套状态写入；
 *  ② 详略必须带 `session_id`（会话级偏好），读的是会话 `metadata.effortLevel` 展平值；
 *  ③ 快速模式是全局偏好，读 `GET /v1/config/fastMode`，与会话无关。
 *
 * 手法：源码扫描（与 `commandExposure.test.ts` 同款，渲染成本高、接线更值得锁）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const readClient = (rel: string): string =>
  readFileSync(resolve(__dirname, rel), "utf-8");

const menuSrc = readClient("../components/ChatArea/ReplyPrefsMenu.tsx");
const inputSrc = readClient("../components/ChatArea/ChatInput.tsx");
const toolbarSrc = readClient("../components/ChatArea/ChatInputToolbar.tsx");
const inputUiSrc = `${inputSrc}\n${toolbarSrc}`;
const flattenSrc = readClient("../services/sessionFlatten.ts");
const typesSrc = readClient("../types/session.ts");

describe("回复设置菜单：写路径复用命令实现", () => {
  it("详略写入走 `effort <level>` 并带上当前会话 id", () => {
    // 分两段断言，避免在普通字符串里写模板占位（no-template-curly-in-string）
    expect(menuSrc).toContain("runCommand(`effort ");
    expect(menuSrc).toContain("`, sessionId)");
  });

  it("快速模式写入走 `fast on` / `fast off`（全局偏好，不带会话）", () => {
    expect(menuSrc).toContain('runCommand(next ? "fast on" : "fast off")');
  });

  it("失败不静默：两条路径都有 toast 提示", () => {
    expect(menuSrc).toContain('t("chat.effortUpdateFailed")');
    expect(menuSrc).toContain('t("chat.fastModeUpdateFailed")');
  });
});

describe("回复设置菜单：读路径", () => {
  it("快速模式读全局配置 fastMode（不猜状态）", () => {
    expect(menuSrc).toContain('configService.get("fastMode")');
    expect(menuSrc).toContain("res?.value === true");
  });

  it("详略读会话展平的 effortLevel，默认 auto", () => {
    expect(menuSrc).toContain('effortLevel ?? "auto"');
    // 展平逻辑已拆至 sessionFlatten.ts（sessionService 仅保留门面调用）
    expect(flattenSrc).toContain("effortLevel:");
    expect(flattenSrc).toContain("raw.metadata?.effortLevel");
  });

  it("会话类型暴露 effortLevel（与后端 metadata 同名字面量）", () => {
    expect(typesSrc).toContain("ReplyEffortLevel");
    expect(typesSrc).toContain("effortLevel?: ReplyEffortLevel");
  });
});

describe("输入区接线（2026-11-05 控制面简化 A′）", () => {
  const replyModeSrc = readClient("../components/ChatArea/ReplyModeMenu.tsx");

  it("ChatInput 渲染「回答模式」并把会话 id / 当前详略传下去", () => {
    expect(inputUiSrc).toContain('import ReplyModeMenu from "./ReplyModeMenu"');
    expect(inputUiSrc).toContain("<ReplyModeMenu");
    expect(inputUiSrc).toContain("sessionId={currentSession?.id}");
    expect(inputUiSrc).toContain("effortLevel={currentSession?.effortLevel}");
  });

  it("档位切换把详略归零（思考预算交给模式，避免两个旋钮争同一预算）", () => {
    expect(replyModeSrc).toContain('runCommand("effort auto", sessionId)');
  });

  it("「快速」档复用全局 fastMode（fast on / fast off），不新增字段", () => {
    expect(replyModeSrc).toContain(
      'runCommand(wantFast ? "fast on" : "fast off")',
    );
    expect(replyModeSrc).toContain('configService.get("fastMode")');
  });

  it("旧入口不再占用工具栏（入口收敛，字段与组件保留）", () => {
    expect(inputUiSrc).not.toContain("<ReplyPrefsMenu");
    expect(inputUiSrc).not.toContain("<WorkModeToggle");
    expect(inputUiSrc).not.toContain("<ApprovalModeToggle");
    expect(inputUiSrc).not.toContain("<TemporarySessionToggle");
  });
});
