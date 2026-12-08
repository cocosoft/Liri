/**
 * 测试期注册 knowledge 的运行时端口（2026-12-08，知识库迁包）
 *
 * 与生产同一映射（`app/src/entrypoints/init.ts` → `bootstrap/knowledgeRuntime.ts`）：
 * `packages/knowledge` 已不 import app 的 AI / 广播单例，未注册时端口 fail-closed 抛错。
 * 由 `app/bunfig.toml` 的 preload 加载，覆盖全量 `bun test`。
 */

import { registerKnowledgeRuntimePorts } from '../src/bootstrap/knowledgeRuntime';

registerKnowledgeRuntimePorts();
