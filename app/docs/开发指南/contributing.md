# 贡献指南

> 最小贡献路径以根目录 [CONTRIBUTING.md](../../../CONTRIBUTING.md) 为唯一事实源；本文档补充常规开发流程与规范。

## 最小可行贡献（三条路径）

第一次贡献不必通读全仓库，优先从下面三条路径中选一条（具体文件/命令见根目录 CONTRIBUTING.md）：

| 路径 | 适合场景 | 关键约束 |
|---|---|---|
| 新增内置工具 | 想加一个工具 | 实现放 `app/src/tools/<域>/`，经 `getToolRegistry()` 唯一入口注册，并跑 `bun run gen:toolnames` 与相关门禁 |
| 修一个通道 bug | 熟悉消息通道 | 实现放 `app/src/channels/<type>/`，入站消息一律走 `routeChannelMessage()`，注册走 `channelBootstrapper` |
| 修一个 lint 门禁误报 | 想参与工程治理 | 先在 `app/package.json#ci` 找到对应门禁复跑确认，再按脚本白名单/例外机制登记并写明理由 |

Issue 可优先挑选 [`good first issue`](https://github.com/cocosoft/Liri/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) 标签。

## 如何贡献

### 报告 Bug

- 使用 Issue 模板报告 Bug
- 提供复现步骤和环境信息
- 附上相关日志和截图

### 提交功能请求

- 清晰描述所需功能
- 说明使用场景
- 讨论实现方案

### 提交代码

1. Fork 项目仓库
2. 创建特性分支: `git checkout -b feature/my-feature`
3. 提交更改: `git commit -m 'feat: add new feature'`
4. 推送到分支: `git push origin feature/my-feature`
5. 创建 Pull Request

## 提交规范

使用语义化提交信息：

```
feat: 新功能
fix: Bug 修复
docs: 文档更新
style: 代码风格
refactor: 重构
test: 测试
chore: 构建/工具
```

## 代码审查

- 所有提交需要经过代码审查
- 审查重点关注：正确性、安全性、性能
- CI 检查必须通过

## 行为准则

- 尊重所有贡献者
- 建设性的反馈
- 专注于技术讨论
