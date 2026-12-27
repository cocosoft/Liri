/**
 * Issue #738：智能路由设置面板更新失败不得静默吞掉，
 * 必须先更新运行时/持久化，再同步本地 config，并展示错误。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const panel = readFileSync(
  resolve(__dirname, "../components/settings/RouterConfigPanel.tsx"),
  "utf-8",
);
const zhSettings = readFileSync(
  resolve(__dirname, "../i18n/locales/zh/settings.ts"),
  "utf-8",
);
const enSettings = readFileSync(
  resolve(__dirname, "../i18n/locales/en/settings.ts"),
  "utf-8",
);

describe("RouterConfigPanel 更新失败反馈（Issue #738）", () => {
  it("async 更新流程先 routerService 后 setConfig，失败走 handleClientError 并展示错误", () => {
    expect(panel).toContain("routerError");
    expect(panel).toContain("handleClientError");
    expect(panel).toContain("await routerService.updateConfig(updated)");
    expect(panel).not.toContain("静默失败");
    const runtimeAt = panel.indexOf(
      "await routerService.updateConfig(updated)",
    );
    const localAt = panel.indexOf('await setConfig("models.router", updated)');
    expect(runtimeAt).toBeGreaterThan(-1);
    expect(localAt).toBeGreaterThan(runtimeAt);
    expect(panel).toContain("setRouterError(");
    expect(panel).toContain("{routerError &&");
  });

  it("中英文 i18n 均提供 routerUpdateFailed 文案", () => {
    expect(zhSettings).toContain("routerUpdateFailed:");
    expect(enSettings).toContain("routerUpdateFailed:");
  });
});
