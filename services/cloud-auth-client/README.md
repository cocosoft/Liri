# cloud-auth-client

Liri Cloud Account 客户端 SDK 核心（Phase 2 基础），零运行时依赖、可独立测试。

## 能力

- OIDC Authorization Code + PKCE（`createLoginRequest` / `exchangeAuthorizationCode`）
- 刷新令牌串行刷新与 single-flight（`refresh` / `getAccessToken`）
- 租户切换（`switchTenant`）
- Device Authorization Flow（`startDeviceAuthorization` / `pollDeviceToken`，处理 `authorization_pending` 与 `slow_down`）
- Cloud API 客户端（`CloudApiClient`）：Bearer 注入、401 单次刷新重试、API 错误信封映射
- 多账号管理（`CloudAccountManager`）：按账号隔离存储键、切换账号时中止在途请求并丢弃迟到响应（LF09），登出仅清理当前账号凭据
- 同步上传预览（`redactForCloudUpload`）：本机递归脱敏凭据/密钥字段、本地路径、Bearer/API key 与循环引用，返回脱敏副本与命中记录，不修改原对象（LF07）
- 显式同步助手（`CloudSyncClient`）：`uploadSession` 必须 `confirm: true`，先本机脱敏再提交云端会话（可带 `Idempotency-Key`，更新必须提供 `version` 触发冲突检测）；`withdrawSession` 确认后删除云端副本
- 类型化资源 API（`CloudResourceApi`）：封装 `/v1/me`、workspace/session 增删改查（自动传递 `Idempotency-Key` 与 `version`）、配额读写、用量分页与汇总、账单生成/查询/标记已支付/作废/退款与退款列表
- 作用域缓存（`ScopedCloudCache`）：按 cloudAccountId/tenantId/userId 分桶，`createLease()` 捕获作用域代次，切换/登出/失效后拒绝迟到写入（LF09）

## 凭据存储边界

SDK 默认使用 `MemoryTokenStore`，仅用于测试/短生命周期 CLI；生产客户端应注入 `PlatformTokenStore`：

- Linux：`secret-tool`（Secret Service）
- macOS：`security` 命令行（generic password）
- Windows：PowerShell DPAPI（`ProtectedData`，CurrentUser 范围），密文写入 `%LOCALAPPDATA%\openliri\cloud-account\*.dpapi`
- 支持注入 `CommandRunner` 进行跨平台单测；命令参数中不包含令牌明文（除 macOS `security` 标准接口要求外）

禁止将 refresh token 写入明文配置、日志或仓库（LF05/LF06）。

## CLI 联调（Device Flow）

```bash
bun run services/cloud-auth-client/src/cli.ts --issuer https://auth.openliri.com --client-id liri-cli
```

CLI 在内存中持有 token（不落盘），登录后调用 `/v1/me` 打印账号与租户摘要，不输出任何 access/refresh token，结束时调用撤销并退出。

## 验证

```bash
cd services/cloud-auth-client
bun test
bun run typecheck
```
