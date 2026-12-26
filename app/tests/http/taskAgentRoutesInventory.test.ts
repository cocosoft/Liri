// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// task-agent 路由清单守卫（P3-2，2026-11-16）
//
// `dispatchTaskAgentRoutes` 是「顺序即语义」的路由表。按领域拆为四个同文件私有分发后，
// 分段顺序（任务登记 → Agent → Voice → TTS）与段内匹配顺序都必须保持；写反不会编译失败，
// 只会静默错配（例如 `/v1/tts/personas/default` 被泛匹配 `([^/]+)` 抢走）。
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const ROUTES = readFileSync(
  new URL(
    '../../src/infrastructure/http/handlers/routes/task-agent-routes.ts',
    import.meta.url
  ),
  'utf8'
);
const VOICE_ROUTES = readFileSync(
  new URL(
    '../../src/infrastructure/http/handlers/routes/voice-routes.ts',
    import.meta.url
  ),
  'utf8'
);

const at = (needle: string, src: string = ROUTES) => src.indexOf(needle);
const countCalls = (handler: string, src: string = ROUTES) =>
  src.split(`await ${handler}(`).length - 1;
const sourceFor = (section: string): string =>
  section === 'dispatchVoiceRoutes' || section === 'dispatchTtsRoutes'
    ? VOICE_ROUTES
    : ROUTES;

/** 各段 handler（与匹配顺序一致） */
const GROUPS: ReadonlyArray<{
  section: string;
  handlers: readonly string[];
}> = [
  {
    section: 'dispatchTaskRegistryRoutes',
    handlers: ['handleListTasks', 'handleCancelTask', 'handleRemoveTask'],
  },
  {
    section: 'dispatchAgentRoutes',
    handlers: [
      'handleListAgentTasks',
      'handleExecuteAgentTask',
      'handleUpdateAgentTask',
      'handleDeleteAgentTask',
      'handleGetAgentProgress',
      'handleGetAgentTaskState',
      'handleGetAgentTaskAudit',
      'handleGetAgentTaskLogs',
      'handleGetAgentTaskOutput',
      'handleRecoverAgentTask',
      'handleAgentTaskChat',
      'handleCancelAgentTask',
    ],
  },
  {
    section: 'dispatchVoiceRoutes',
    handlers: [
      'handleSTTTranscribe',
      'handleGetVoiceSettings',
      'handleUpdateVoiceSettings',
      'handleStartVoiceSession',
      'handleEndVoiceSession',
      'handleListVoiceSessions',
      'handleGetVoiceSession',
      'handleVoiceUpload',
      'handleVoiceStream',
      'handleTTSSynthesize',
      'handleListVoiceProviders',
      'handleVoiceHealth',
      'handleListVoices',
      'handleTestWakeWord',
      'handleWakeStart',
      'handleWakeStop',
      'handleWakeStatus',
    ],
  },
  {
    section: 'dispatchTtsRoutes',
    handlers: [
      'handleListTTSProviders',
      'handleSaveProviderConfig',
      'handleListPersonas',
      'handleCreatePersona',
      'handleGetDefaultPersona',
      'handleListPersonaBindings',
      'handleGetPersona',
      'handleUpdatePersona',
      'handleDeletePersona',
      'handleTTSSynthesizeAlias',
      'handleTTSStop',
      'handleTTSHealth',
      'handleSetDefaultPersona',
      'handleBindPersona',
      'handleUnbindPersona',
    ],
  },
];

describe('task-agent 路由清单', () => {
  it('每个 handler 各调用一次（无遗漏、无重复注册）', () => {
    for (const { section, handlers } of GROUPS) {
      for (const handler of handlers) {
        expect(countCalls(handler, sourceFor(section))).toBe(1);
      }
    }
  });

  it('主函数按 任务登记 → Agent → Voice → TTS 顺序串接四段', () => {
    const order = GROUPS.map((g) => at(`await ${g.section}(`));
    for (let i = 1; i < order.length; i++) {
      expect(order[i - 1]).toBeGreaterThan(-1);
      expect(order[i - 1]).toBeLessThan(order[i]!);
    }
  });

  it('段内 handler 顺序与匹配顺序一致', () => {
    for (const { section, handlers } of GROUPS) {
      const src = sourceFor(section);
      const positions = handlers.map((h) => at(`await ${h}(`, src));
      for (let i = 1; i < positions.length; i++) {
        expect(positions[i]).toBeGreaterThan(positions[i - 1]!);
      }
    }
  });

  it('agent 任务 execute/history/update/delete 有显式路由且 history 先于泛匹配 :id', () => {
    expect(ROUTES).toContain("'/v1/agents/tasks/execute'");
    expect(ROUTES).toContain("'/v1/agents/tasks/history'");
    expect(ROUTES).toContain(
      "method === 'PUT' && url.match(/^\\/v1\\/agents\\/tasks\\/([^/]+)$/)"
    );
    expect(ROUTES).toContain(
      "method === 'DELETE' && url.match(/^\\/v1\\/agents\\/tasks\\/([^/]+)$/)"
    );
    const historyAt = ROUTES.indexOf("'/v1/agents/tasks/history'");
    const genericAt = ROUTES.indexOf('/^\\/v1\\/agents\\/tasks\\/([^/]+)$/');
    expect(historyAt).toBeGreaterThan(-1);
    expect(genericAt).toBeGreaterThan(-1);
    expect(historyAt).toBeLessThan(genericAt);
  });

  it('personas 的精确 GET 先于泛匹配 ([^/]+)', () => {
    const specificDefault = at(
      "url === '/v1/tts/personas/default'",
      VOICE_ROUTES
    );
    const specificBindings = at(
      "url === '/v1/tts/personas/bindings'",
      VOICE_ROUTES
    );
    const generic = at('/^\\/v1\\/tts\\/personas\\/([^/]+)$/', VOICE_ROUTES);
    expect(specificDefault).toBeGreaterThan(-1);
    expect(specificBindings).toBeGreaterThan(-1);
    expect(generic).toBeGreaterThan(-1);
    expect(specificDefault).toBeLessThan(generic);
    expect(specificBindings).toBeLessThan(generic);
  });

  it('每段与主函数都以 return false 兜底（未匹配不得吞请求）', () => {
    // 四段分发（任务/Agent 在 task-agent-routes，Voice/TTS 在 voice-routes）+ 主函数各一处兜底
    expect(
      ROUTES.split('  return false;\n}').length -
        1 +
        (VOICE_ROUTES.split('  return false;\n}').length - 1)
    ).toBe(5);
    expect(ROUTES.trimEnd().endsWith('return false;\n}')).toBe(true);
    expect(VOICE_ROUTES.trimEnd().endsWith('return false;\n}')).toBe(true);
  });
});
