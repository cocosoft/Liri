# 开发指南

本文档面向希望参与 Liri 开发的开发者。

## 目录

### 入门

| 文档 | 说明 |
|------|------|
| [开始开发](getting-started.md) | 环境搭建、安装配置、开发命令、项目约定 |
| [项目架构](architecture.md) | 完整目录树、核心设计模式、启动流程 |

### 扩展开发

| 文档 | 说明 |
|------|------|
| [添加 AI 提供商](add-ai-provider.md) | AIProvider 接口实现、完整代码示例、注册流程 |
| [添加平台渠道](add-platform-channel.md) | ChannelInterface 接口、10+ 参考实现、Home Channel/Thread |
| [添加工具/命令/技能](add-tool-command-skill.md) | BaseTool 继承、Command 接口、技能 YAML front matter |

### 规范

| 文档 | 说明 |
|------|------|
| [代码风格](code-style.md) | TypeScript 编码规范、命名/导入/代码组织 |
| [模块开发规范](module-dev.md) | 模块结构、依赖注入、测试要求 |
| [模块到插件迁移](module-to-plugin-migration.md) | 四阶段迁移策略、PluginAPI 使用、热加载 |
| [测试指南](testing.md) | 测试框架、编写运行、测试策略 |
| [安全体系](security.md) | 6 大安全子系统、不可退步红线、编码 Checklist |

### 协作

| 文档 | 说明 |
|------|------|
| [贡献指南](contributing.md) | 最小贡献路径、贡献流程、提交规范、代码审查 |
| [API 参考](api-reference.md) | 核心模块 API 参考 |
