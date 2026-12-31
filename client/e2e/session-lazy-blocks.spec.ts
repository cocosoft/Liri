import { test, expect, type APIRequestContext } from "@playwright/test";

/**
 * 会话消息过程块懒加载 E2E（真实浏览器）。
 *
 * 从真实会话列表中挑选首条携带 blocksOffset 的消息（首屏传输层只发送尾部过程块），
 * 在浏览器中打开该会话并点击「加载更早过程」，验证：
 * - 浏览器真实发起 GET /v1/sessions/:id/messages/:messageId/blocks 回补请求；
 * - 请求返回 200；
 * - 回补后按钮剩余块数下降，消息内容仍正常显示。
 *
 * 不依赖固定会话 ID；无懒加载数据时显式 skip（空库/CI）。
 */

const BACKEND_PORT = process.env.LIRI_HTTP_PORT || "18990";
const BACKEND = `http://127.0.0.1:${BACKEND_PORT}`;

interface SessionListItem {
  id: string;
  title?: string;
  metadata?: { moduleType?: string };
}

interface MessageListItem {
  id: string;
  blocksOffset?: number;
}

async function findLazySession(
  request: APIRequestContext,
): Promise<{ session: SessionListItem; messageId: string; remaining: number } | null> {
  const res = await request.get(`${BACKEND}/v1/sessions?limit=100`);
  if (!res.ok()) return null;
  const list = (await res.json()) as SessionListItem[] | { sessions?: SessionListItem[] };
  const sessions = Array.isArray(list) ? list : list.sessions ?? [];
  for (const session of sessions.slice(0, 20)) {
    // 项目会话不在 /chat 侧栏展示；优先挑选 chat 会话
    if (session.metadata?.moduleType === "project") continue;
    const mres = await request.get(
      `${BACKEND}/v1/sessions/${encodeURIComponent(session.id)}/messages?limit=10&maxVisible=5`,
    );
    if (!mres.ok()) continue;
    const body = (await mres.json()) as { messages?: MessageListItem[] };
    const lazy = (body.messages ?? []).find(
      (message) => typeof message.blocksOffset === "number" && message.blocksOffset > 0,
    );
    if (lazy) {
      return {
        session,
        messageId: lazy.id,
        remaining: lazy.blocksOffset!,
      };
    }
  }
  return null;
}

test.describe("会话消息过程块懒加载 E2E", () => {
  test("点击加载更早过程会回补 blocks 并减少剩余块数", async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const target = await findLazySession(request);
    test.skip(!target, "当前环境没有 blocksOffset > 0 的会话消息，跳过懒加载 E2E");

    const title = target!.session.title?.trim() || "未命名会话";
    await page.goto("/chat");
    await expect(
      page.locator('[data-testid="session-list-scroll"]'),
    ).toBeVisible({ timeout: 20_000 });

    // 会话切换是异步 Promise（后端 switch + 消息加载）；必须等主区标题切到目标会话，
    // 否则会点到旧会话残留的“加载更早过程”按钮，等待目标消息的 blocks 响应必然超时。
    const row = page.locator(`#session-item-${target!.session.id}`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.getByRole("button").first().click();
    await expect(page.locator("main h2").first()).toContainText(title, {
      timeout: 15_000,
    });

    const button = page
      .getByRole("button", { name: /加载更早过程/ })
      .first();
    await expect(button).toBeVisible({ timeout: 20_000 });

    const readRemaining = async (): Promise<number | null> => {
      // 回补完成后剩余归零，按钮会被组件移除 —— 此时视为剩余 0 块
      if ((await button.count()) === 0) return 0;
      const text =
        (await button.textContent({ timeout: 2000 }).catch(() => "")) ?? "";
      const match = text.match(/剩余\s*(\d+)\s*块/);
      return match ? Number(match[1]) : null;
    };
    const before = await readRemaining();

    const responsePromise = page.waitForResponse(
      (res) =>
        res.request().method() === "GET" &&
        res.url().includes(`/messages/${target!.messageId}/blocks`) &&
        res.status() === 200,
      { timeout: 20_000 },
    );
    await button.click();
    await responsePromise;

    await expect
      .poll(async () => {
        if (before === null) {
          // i18n 文案未带数字时，以按钮状态变化/消失作为回补成功信号
          return (await button.count()) === 0 || !(await button.isVisible()) ? 1 : 0;
        }
        const after = await readRemaining();
        return after === null ? 0 : before - after;
      })
      .toBeGreaterThan(0);
  });
});
