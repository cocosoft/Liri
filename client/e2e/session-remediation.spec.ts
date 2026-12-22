import { test, expect, type APIRequestContext } from "@playwright/test";

/**
 * 会话模块基础 E2E（P4-2，2026-12-21）
 *
 * 覆盖会话列表装配与两个真实会话之间的切换（不触发真实 AI）。
 * 通过后端 API 创建临时空会话，测试结束清理；空会话默认折叠，测试会先点开"空会话"开关。
 */

const BACKEND_PORT = process.env.LIRI_HTTP_PORT || "18990";
const BACKEND = `http://127.0.0.1:${BACKEND_PORT}`;

async function createChatSession(
  request: APIRequestContext,
  title: string,
): Promise<string> {
  const res = await request.post(`${BACKEND}/v1/sessions`, {
    data: { title, moduleType: "chat" },
  });
  expect(res.ok(), `create session failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  const body = (await res.json()) as {
    id?: string;
    session?: { id?: string };
  };
  const id = body.id ?? body.session?.id;
  expect(id, "create session response missing id").toBeTruthy();
  return id as string;
}

async function deleteSessions(
  request: APIRequestContext,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return;
  await request.post(`${BACKEND}/v1/sessions/batch-delete`, {
    data: { ids },
  });
}

test.describe("会话模块基础交互 E2E", () => {
  test("会话列表渲染并在两个临时会话间切换", async ({ page, request }) => {
    test.setTimeout(60_000);
    const stamp = Date.now();
    const titleA = `E2E 会话 A ${stamp}`;
    const titleB = `E2E 会话 B ${stamp}`;
    const ids: string[] = [];
    try {
      ids.push(await createChatSession(request, titleA));
      ids.push(await createChatSession(request, titleB));

      await page.goto("/chat");
      await expect(
        page.locator('[data-testid="session-list-scroll"]'),
      ).toBeVisible({ timeout: 20_000 });

      // 空会话默认折叠；展开后应能看到刚创建的两个会话
      const emptyToggle = page.locator('[data-testid="empty-sessions-toggle"]');
      if ((await emptyToggle.count()) > 0) {
        await emptyToggle.first().click();
      }
      await expect(page.getByText(titleA, { exact: false }).first()).toBeVisible(
        { timeout: 15_000 },
      );
      await expect(page.getByText(titleB, { exact: false }).first()).toBeVisible(
        { timeout: 15_000 },
      );

      // 切换到 A 再切到 B，页面不崩溃且目标会话行仍可见
      await page.getByText(titleA, { exact: false }).first().click();
      await expect(page.getByText(titleA, { exact: false }).first()).toBeVisible(
        { timeout: 10_000 },
      );
      await page.getByText(titleB, { exact: false }).first().click();
      await expect(page.getByText(titleB, { exact: false }).first()).toBeVisible(
        { timeout: 10_000 },
      );
    } finally {
      await deleteSessions(request, ids);
    }
  });
});
