/**
 * 测试用最小 `CoreApiAppDeps` 夹具（2026-12-27，P1-2 切片 8 引入）。
 *
 * 用于直接调用 handler/route 且需要真实 CoreAPI 方法（经组合根门面取值）的契约测试：
 * 只填必需字段的最小忠实桩，并按用例覆盖所需门面（如 `a2aPort` / `fastModeState`）。
 */
import type { CoreApiAppDeps } from '../../src/runtime/api/CoreAPIImpl';
import {
  createAiOpsFacade,
  createLlmChatAiFacade,
  createSemanticStoreOpsFacade,
} from '../../src/entrypoints/coreApiAppDepsFacades';

export function minimalCoreApiAppDeps(
  overrides: Partial<CoreApiAppDeps> = {}
): CoreApiAppDeps {
  return {
    chatManager: {},
    toolManager: { getInner: () => ({}) },
    converterEngine: {},
    fileTypeDetector: {},
    router: {
      resolveDefault: () => '',
      resolveWithPhase: () => null,
      resolveChat: async () => '',
    },
    getCheckpointService: () => ({}),
    createAutoCompactService: () => ({}),
    globalEmbeddingManager: {},
    commandsOps: () => ({
      listCommands: async () => [],
      executeCommand: async () => ({}),
    }),
    knowledgeDocsProvider: {
      buildIndex: async () => [],
      clearCache: async () => {},
    },
    dreamOps: {
      listCycles: async () => ({}),
      queryCycles: async () => ({ cycles: [], stats: {} }),
      getCycle: async () => null,
      readMetrics: async () => null,
    },
    autoReplyOps: async () => ({}) as never,
    buddyOps: () => ({}) as never,
    aiOps: createAiOpsFacade(),
    semanticStoreOps: createSemanticStoreOpsFacade(),
    llmChatAi: createLlmChatAiFacade(),
    ...overrides,
  } as unknown as CoreApiAppDeps;
}
