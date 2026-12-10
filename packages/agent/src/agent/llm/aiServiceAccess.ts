/**
 * AI 服务门面访问器（2026-12-10，S5 期 1）
 *
 * `packages/agent` 不再 import app 的 `aiService` 默认导出；实现由组合根经
 * `AiRuntimePort` 注入（契约见 `@openliri/infra/utils/aiContract`）。
 *
 * **为什么是函数而不是模块级常量**：端口在启动期/测试 preload 注册，
 * 模块加载期读取会耦合加载顺序（未注册即抛错）。函数形式保持懒解析。
 */
import type { AIService } from '@openliri/infra/utils/aiContract';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';

export function getAiService(): AIService {
  return getAiRuntimePort().aiService;
}
