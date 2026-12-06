// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 启动续接的**测试夹具闸门**（2026-12-06，真机事故）。
 *
 * 事故：测试夹具会话 id 形如 `sess-goal-1` / `sess_query_1`；部分用例未完全隔离数据目录，
 * 把 `active` 目标写进了真实 `~/.pyapp/data/app.db`。应用重启时 `GOAL_STARTUP_RESUME`
 * （默认开）扫描最近 24h 的未终结目标并无差别续接 ⇒ 在 `sess-goal-1` 上跑了
 * **10 轮真实模型调用 / 25,384 tokens**（事件 seq 446–453）。
 *
 * 处置：续接类扫描**排除测试夹具前缀** `sess-` / `sess_`（本仓测试夹具的稳定约定）。
 * 这样即便测试隔离再次泄漏进真实库，也不会在重启后触发真实模型调用。
 *
 * 为什么用"排除前缀"而不是"只认 `session_` 前缀"：后者会改变单元测试里常用的
 * `s1` / `p1` 等夹具 id 的续接语义（大量用例需改），而污染源实测全部为 `sess-*`；
 * 故选择最小且可证伪的判据。
 *
 * 这是运行时的**防御闸**，不替代测试隔离（`tests/setupIsolateDataDir.ts`）本身。
 */
const TEST_FIXTURE_SESSION_RE = /^sess[-_]/i;

/** 是否允许被启动续接（排除测试夹具会话）。 */
export function isResumableUserSessionId(
  sessionId: string | undefined | null
): boolean {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    !TEST_FIXTURE_SESSION_RE.test(sessionId)
  );
}
