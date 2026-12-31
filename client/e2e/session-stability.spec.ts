import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

/**
 * 会话稳定性真机 E2E（Task 2 / Task 8）。
 *
 * 默认跳过；需配合隔离后端 + 脚本化 LLM 替身运行：
 *   STABILITY_E2E=1 E2E_BACKEND_URL=http://127.0.0.1:18990 bun run test:e2e -- e2e/session-stability.spec.ts
 *
 * 替身按用户消息标记返回不同延迟/文本（stream=true 走 SSE；非流请求快速返回）：
 * - `[LONG]` 65s → `LONG_OK`
 * - `[SWITCH5]` 8s → `SWITCH5_OK`
 * - `[SWITCH35]` 40s → `SHOULD_ABORT`
 * - `[STOP]` 10s → `STOP_SHOULD_NOT`
 * - `[RETRY]` / `[QUICK]` 100ms → `RETRY_OK` / `QUICK_OK`
 * - `[BURST]` 高频发送 ≥2000 个 text chunk（约 1~3s）→ 最终 `BURST_OK`（#2785 回放批处理验收）
 * 覆盖：
 * - >60s 长流中刷新页面 → 自动 attach 追平、最终正常完成；
 * - 切会话离开 5s 返回 → 自动 attach 追平；
 * - 切会话离开 35s（>30s 宽限）→ 安全收尾 + 立即重试无 30s SimpleMutex/空错误；
 * - 显式停止 → 立即取消 + 下一条消息快速成功；
 * - `[BURST]` 高频回放中刷新/重新 attach → 正文完整且无 `action:"attachStream"` 错误上报。
 *
 * 运行隔离要求：使用临时 `LIRI_HOME` 的隔离后端 + 上述 LLM 替身；禁止指向用户真实数据目录。
 */

const BACKEND = process.env.E2E_BACKEND_URL || "http://127.0.0.1:18990";
const ENABLED = process.env.STABILITY_E2E === "1";

test.describe("会话稳定性真机 E2E", () => {
  test.skip(!ENABLED, "需要 STABILITY_E2E=1 + 脚本化 LLM 替身（隔离数据目录）");

  async function createSession(
    request: APIRequestContext,
    title: string,
  ): Promise<string> {
    const res = await request.post(`${BACKEND}/v1/sessions`, {
      data: { title, moduleType: "chat" },
    });
    expect(res.ok(), `create session failed: ${res.status()}`).toBeTruthy();
    const body = await res.json();
    const id = body.id ?? body.session?.id;
    expect(id).toBeTruthy();
    return id as string;
  }

  async function selectSession(page: Page, title: string): Promise<void> {
    const sidebar = page.locator('[data-testid="session-list-scroll"]');
    const row = sidebar
      .getByRole("button", { name: new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) })
      .first();
    if (!(await row.isVisible().catch(() => false))) {
      const toggle = page.locator('[data-testid="empty-sessions-toggle"]');
      if ((await toggle.count()) > 0) await toggle.first().click();
    }
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    // 会话切换是异步 Promise（含后端切换 + 消息加载）；等主标题落到目标会话后再发送/断言
    await expect(page.locator("main h2").first()).toContainText(title, {
      timeout: 15_000,
    });
  }

  async function sendMessage(page: Page, text: string): Promise<void> {
    const textarea = page.locator("textarea").first();
    await expect(textarea).toBeEnabled({ timeout: 15_000 });
    await textarea.fill(text);
    await textarea.press("Enter");
  }

  async function stopButton(page: Page) {
    return page.getByRole("button", { name: "停止 AI 回复" });
  }

  async function assistantMessages(request: APIRequestContext, sessionId: string) {
    const res = await request.get(`${BACKEND}/v1/sessions/${sessionId}/messages`);
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    return (body.messages ?? []) as Array<{
      role: string;
      content: string;
      finishReason?: string;
    }>;
  }

  test(">60s 长流中刷新页面 ⇒ 自动 attach 追平并完成（不中断/不空回复）", async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const title = `E2E Long Refresh ${Date.now()}`;
    const sid = await createSession(request, title);
    await page.goto("/chat");
    await expect(
      page.locator('[data-testid="session-list-scroll"]'),
    ).toBeVisible({ timeout: 20_000 });
    await selectSession(page, title);
    await sendMessage(page, "[LONG] 长任务刷新验收");
    await expect(await stopButton(page)).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(2500);

    await page.reload();
    await expect(
      page.locator('[data-testid="session-list-scroll"]'),
    ).toBeVisible({ timeout: 20_000 });
    // 刷新后不手动点「接入」/不重新选择会话：由 ChatArea 自动 attach 追平
    await expect(page.getByText("LONG_OK", { exact: false }).first()).toBeVisible({
      timeout: 90_000,
    });
    await expect(
      page.getByText("该回复已中断", { exact: false }),
    ).toHaveCount(0);

    await expect
      .poll(async () => {
        const msgs = await assistantMessages(request, sid);
        const last = [...msgs].reverse().find((m) => m.role === "assistant");
        return last?.finishReason ?? "none";
      }, { timeout: 15_000 })
      .not.toBe("canceled");
    const msgs = await assistantMessages(request, sid);
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    expect(last?.content).toContain("LONG_OK");
  });

  test("切会话离开 5s 返回 ⇒ 自动 attach 追平并完成", async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);
    const stamp = Date.now();
    const titleA = `E2E Switch5 A ${stamp}`;
    const titleB = `E2E Switch5 B ${stamp}`;
    const sidA = await createSession(request, titleA);
    await createSession(request, titleB);
    await page.goto("/chat");
    await expect(
      page.locator('[data-testid="session-list-scroll"]'),
    ).toBeVisible({ timeout: 20_000 });
    await selectSession(page, titleA);
    await sendMessage(page, "[SWITCH5] 切会话 5s");
    await expect(await stopButton(page)).toBeVisible({ timeout: 15_000 });
    await selectSession(page, titleB);
    await page.waitForTimeout(5000);
    await selectSession(page, titleA);
    await expect(page.getByText("SWITCH5_OK", { exact: false }).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByText("该回复已中断", { exact: false }),
    ).toHaveCount(0);
    const msgs = await assistantMessages(request, sidA);
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    expect(last?.content).toContain("SWITCH5_OK");
  });

  test("切会话离开 35s ⇒ 宽限到期安全收尾，立即重试快速成功", async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const stamp = Date.now();
    const titleA = `E2E Switch35 A ${stamp}`;
    const titleB = `E2E Switch35 B ${stamp}`;
    const sidA = await createSession(request, titleA);
    await createSession(request, titleB);
    await page.goto("/chat");
    await expect(
      page.locator('[data-testid="session-list-scroll"]'),
    ).toBeVisible({ timeout: 20_000 });
    await selectSession(page, titleA);
    await sendMessage(page, "[SWITCH35] 切会话 35s");
    await expect(await stopButton(page)).toBeVisible({ timeout: 15_000 });
    await selectSession(page, titleB);
    await page.waitForTimeout(35_000);
    await expect
      .poll(async () => {
        const r = await request.get(`${BACKEND}/v1/sessions/${sidA}/streaming`);
        const j = await r.json();
        return Boolean(j.streaming);
      }, { timeout: 15_000 })
      .toBe(false);

    await selectSession(page, titleA);
    // 首块前即被宽限中止：后端 request/end=aborted，不落空 error 回复气泡
    await expect(page.getByText("[SWITCH35]", { exact: false }).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText("操作异常", { exact: false })).toHaveCount(0);
    await expect(page.getByText("SimpleMutex", { exact: false })).toHaveCount(0);
    await expect(page.getByText("上一条回复仍在生成中", { exact: false })).toHaveCount(0);
    const startedAt = Date.now();
    await sendMessage(page, "[RETRY] 重试");
    await expect(page.getByText("RETRY_OK", { exact: false }).first()).toBeVisible({
      timeout: 15_000,
    });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(5000);
    await expect(page.getByText("SimpleMutex", { exact: false })).toHaveCount(0);
    await expect(page.getByText("上一条回复仍在生成中", { exact: false })).toHaveCount(0);
    const msgs = await assistantMessages(request, sidA);
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    expect(last?.content).toContain("RETRY_OK");
    expect(
      msgs
        .filter((m) => m.role === "assistant")
        .every((m) => m.content.trim().length > 0),
    ).toBe(true);
  });

  test("显式停止 ⇒ 立即取消，下一条消息快速成功", async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);
    const title = `E2E Stop ${Date.now()}`;
    const sid = await createSession(request, title);
    await page.goto("/chat");
    await expect(
      page.locator('[data-testid="session-list-scroll"]'),
    ).toBeVisible({ timeout: 20_000 });
    await selectSession(page, title);
    await sendMessage(page, "[STOP] 显式停止验收");
    const stop = await stopButton(page);
    await expect(stop).toBeVisible({ timeout: 15_000 });
    await stop.click();
    await expect(stop).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText("STOP_SHOULD_NOT", { exact: false })).toHaveCount(0);

    const startedAt = Date.now();
    await sendMessage(page, "[QUICK] 停止后立即重试");
    await expect(page.getByText("QUICK_OK", { exact: false }).first()).toBeVisible({
      timeout: 10_000,
    });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(5000);
    await expect(page.getByText("SimpleMutex", { exact: false })).toHaveCount(0);
    await expect(page.getByText("上一条回复仍在生成中", { exact: false })).toHaveCount(0);
    const msgs = await assistantMessages(request, sid);
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    expect(last?.content).toContain("QUICK_OK");
  });

  test("[BURST] 高频回放中刷新并重新 attach ⇒ 正文完整且无 attachStream 错误上报", async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const attachReports: string[] = [];
    page.on("request", (req) => {
      if (!req.url().includes("/v1/errors/report")) return;
      const body = req.postData() ?? "";
      if (
        body.includes('"action":"attachStream"') ||
        body.includes('"action": "attachStream"')
      ) {
        attachReports.push(body);
      }
    });
    const title = `E2E Burst ${Date.now()}`;
    const sid = await createSession(request, title);
    await page.goto("/chat");
    await expect(
      page.locator('[data-testid="session-list-scroll"]'),
    ).toBeVisible({ timeout: 20_000 });
    await selectSession(page, title);
    await sendMessage(page, "[BURST] 高频回放验收");
    await expect(await stopButton(page)).toBeVisible({ timeout: 15_000 });
    // 流进行中刷新页面，触发自动重新 attach（服务端回放 ≥2000 帧）
    await page.waitForTimeout(1500);
    await page.reload();
    await expect(
      page.locator('[data-testid="session-list-scroll"]'),
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByText("BURST_OK", { exact: false }).first(),
    ).toBeVisible({ timeout: 60_000 });
    expect(attachReports).toEqual([]);
    const msgs = await assistantMessages(request, sid);
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    expect(last?.content).toContain("BURST_OK");
  });
});
