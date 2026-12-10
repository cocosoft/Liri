/**
 * 测试期注册 `project` 的 workspace 存储端口（2026-12-01，packages 独立化 P2）
 *
 * 与生产同一映射（`app/src/entrypoints/spiWiring.ts`）：`packages/project` 已不 import
 * app/src 的 `ProjectItemStore` / `ProjectStore`，未注册时端口 fail-closed 抛错。
 * 由 `app/bunfig.toml` 的 preload 加载，覆盖全量 `bun test`。
 */

import { registerProjectWorkspacePorts } from '@modules/project/projectWorkspacePorts';
import { registerAgentRoleStoreProvider } from '@openliri/tool-agent/AgentTool/agentRolePort';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';
import { getAgentRoleStore } from '@modules/workspace/AgentRoleStore';
import { createProjectStore } from '@modules/workspace/ProjectStore.js';
import { WorkItemStore } from '@modules/workspace/WorkItemStore.js';
import { registerCompactionRuntimeImpl } from '../src/context/compactionRuntimeImpl';
import { registerAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
// `ai` 属 module-registry 托管模块 ⇒ 静态直连被门禁禁止，测试 setup 用动态导入取同一实现
const {
  default: aiService,
  providerRegistry,
  trackUsage,
} = await import('@modules/ai');
const { resolveModelRoute } =
  await import('@modules/ai/router/resolveModelRoute.js');

registerProjectWorkspacePorts({
  createProjectItemStore: (projectId, dataDir) =>
    new ProjectItemStore(projectId, dataDir),
  createProjectStore: (dataDir) =>
    createProjectStore(dataDir, new WorkItemStore(dataDir)),
});

// 2026-12-10（P0）：tool-agent 的 AgentRoleStore 端口，与生产同一映射
registerAgentRoleStoreProvider(() => getAgentRoleStore());

// 2026-12-10（P1）：context-engine 的压缩运行时端口（AI 服务 / 摘要路由 / 预算水位 / Schema 熵）
registerCompactionRuntimeImpl();

// 2026-12-10（S3 期 2）：AI 运行时端口（模型路由 / provider 查询 / 用量记账 / AI 服务门面）
registerAiRuntimePort({
  resolveModelRoute: (route, options) => resolveModelRoute(route, options),
  providerRegistry,
  trackUsage: (raw, meta) => trackUsage(raw as never, meta as never),
  aiService,
});
