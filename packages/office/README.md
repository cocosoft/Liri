# `@openliri/office` — 办公业务包

> 分层：**app**（R42 物理边界）｜入口：`@openliri/office`、`@openliri/office/doc`、`@openliri/office/mail`、`@openliri/office/calendar`
> 设计事实源：[.trae/specs/module-extraction-to-packages.md](../../.trae/specs/module-extraction-to-packages.md)（§8 决策、§10 实施记录）

## 职责

承载办公域**纯业务实现**，不触碰 app 全局单例：

| 子路径 | 内容 |
|---|---|
| `src/office/doc/` | 文档流水线、模板引擎、检测/编排、安装审计、执行守卫 |
| `src/office/mail/` | 邮件工具、类型、渠道处理 |
| `src/office/calendar/` | 日历工具、日程索引、合并、提醒钩子 |
| `src/office/email/` | 邮件配置/收发/读取（原 `app/packages/office/email` 迁入） |

## 与 app 的边界

以下**留在 app**（装配层），外部能力经 `src/office/ports.ts` 注入：

- `DocModule` / `MailModule` / `CalendarModule` 生命周期与工具注册；
- `modules/doc/api/officeHandlers.ts`（HTTP 适配）；
- workflow seam 注册（`WorkflowProviderPort`）与 `CronJobStore` 装配（`CronJobStorePort`）。

包内**禁止** import `app/src`（`bun run lint:package-independence`）。

## 验证

```bash
bun run typecheck
bun run ci            # 含 lint:infra（R42）、lint:package-independence、contract:golden
```
