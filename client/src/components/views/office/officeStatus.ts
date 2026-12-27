/**
 * 办公模块状态响应解析（前端）
 *
 * `/v1/mail/status` 在模块可调用时恒返回 200，是否已配置邮箱应看能力字段
 * `accountCount`，不能用 HTTP 层 `ok` 代替（否则未配置账户也会显示「已配置」）。
 */

/** 从 GET /v1/mail/status 响应解析已配置账户数；错误/缺字段/非法值返回 0 */
export function mailAccountCountFromStatus(res: unknown): number {
  const envelope = res as
    | {
        ok?: boolean;
        data?: { data?: { accountCount?: unknown } };
      }
    | null
    | undefined;
  if (!envelope || envelope.ok !== true) return 0;
  const count = envelope.data?.data?.accountCount;
  return typeof count === "number" && Number.isFinite(count) && count > 0
    ? Math.floor(count)
    : 0;
}

/** 是否已配置邮箱账户（请求成功且 accountCount > 0） */
export function isMailConfiguredFromStatus(res: unknown): boolean {
  return mailAccountCountFromStatus(res) > 0;
}
