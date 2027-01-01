/**
 * P3 路由器/Worker 硬分离（宿主层）：主会话只路由/交接，不把助手技术计划当作 Worker 任务源。
 * Worker（PDCA/PDL）的目标源优先取用户本轮原话。
 */
import { describe, expect, it } from 'bun:test';
import {
  PdcaLaunchCoordinator,
  type PdcaLaunchDeps,
} from '../../src/chat/manager/pdcaLaunch';
import type { PdcaLauncher } from '../../src/chat/launchers/PdcaLauncher';
import type { ChatSession } from '@modules/session/types/session.js';

function makeDeps(
  launcher: PdcaLauncher,
  userText: string
): PdcaLaunchDeps {
  return {
    launchingSessions: new Set<string>(),
    getPdcaLauncher: () => launcher,
    shouldUsePlanDrivenLoop: () => true,
    shouldUseCodeMode: () => false,
    appendStreamEvent: async () => ({}),
    persistSessionMetadata: async () => {},
    recentUserText: () => userText,
    emitDecisionEvent: async () => {},
    writeDecisionAudit: async () => {},
  };
}

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

function session(user: string, assistant: string): ChatSession {
  return {
    id: `sess-role-${Math.random().toString(36).slice(2, 8)}`,
    metadata: {},
    messages: [
      { id: 'u-1', role: 'user', content: user },
      { id: 'a-1', role: 'assistant', content: assistant },
    ],
  } as unknown as ChatSession;
}

describe('P3 路由器/Worker 硬分离', () => {
  it('maybeLaunch：有用户原话时，不以主会话助手技术方案作为 Worker 描述', async () => {
    const descriptions: string[] = [];
    const launcher = {
      launch: async (_projectId: string, description: string) => {
        descriptions.push(description);
      },
      launchResearch: async () => {},
    } as unknown as PdcaLauncher;
    const coordinator = new PdcaLaunchCoordinator(
      makeDeps(launcher, '修复登录超时问题')
    );
    coordinator.maybeLaunch(
      session('修复登录超时问题', '## 助手技术方案\n1. 先改 login.ts，再改 timeout.ts'),
      '## 助手技术方案\n1. 先改 login.ts，再改 timeout.ts',
      'proj-role',
      '修复登录超时问题'
    );
    await flush();
    await flush();
    expect(descriptions).toEqual(['修复登录超时问题']);
  });

  it('onLongTaskSignal：升级交给 Worker 的目标是用户原话，而不是助手技术计划', async () => {
    const escalated: Array<{ assistantContent?: string }> = [];
    const coordinator = new PdcaLaunchCoordinator(
      makeDeps(
        {
          launch: async () => {},
          launchResearch: async () => {},
        } as unknown as PdcaLauncher,
        '把这次复核做完'
      )
    );
    (
      coordinator as unknown as {
        escalateViaBareSession: (p: {
          assistantContent?: string;
        }) => Promise<void>;
      }
    ).escalateViaBareSession = async (p) => {
      escalated.push(p);
    };
    const longTaskSession = {
      id: 'sess-role-long',
      metadata: {},
      messages: [
        { id: 'u-0', role: 'user', content: '先看一下现状' },
        { id: 'u-1', role: 'user', content: '把这次复核做完' },
        {
          id: 'a-1',
          role: 'assistant',
          content: '## 助手的详细技术计划\n步骤 1... 步骤 2...',
        },
      ],
    } as unknown as ChatSession;
    await coordinator.onLongTaskSignal(longTaskSession, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    expect(escalated).toHaveLength(1);
    expect(escalated[0]?.assistantContent).toBe('把这次复核做完');
  });

  it('escalateViaBareSession：有用户原话时优先用用户原话作为描述', async () => {
    const launches: string[] = [];
    const coordinator = new PdcaLaunchCoordinator(
      makeDeps(
        {
          launch: async (_projectId: string, description: string) => {
            launches.push(description);
          },
          launchResearch: async () => {},
        } as unknown as PdcaLauncher,
        '实现导出功能'
      )
    );
    (
      coordinator as unknown as {
        autoCreateProject: () => Promise<string>;
        maybeLaunch: (
          s: ChatSession,
          description: string,
          projectId: string,
          lastUser: string,
          opts?: { skipDurableLaunchGuard?: boolean }
        ) => void;
      }
    ).autoCreateProject = async () => 'proj-1';
    const originalMaybeLaunch = coordinator.maybeLaunch.bind(coordinator);
    (
      coordinator as unknown as {
        maybeLaunch: (
          s: ChatSession,
          description: string,
          projectId: string,
          lastUser: string,
          opts?: { skipDurableLaunchGuard?: boolean }
        ) => void;
      }
    ).maybeLaunch = (s, description, projectId, lastUser, opts) => {
      launches.push(description);
      void originalMaybeLaunch;
    };
    await coordinator.escalateViaBareSession({
      session: session('实现导出功能', '助手技术方案：先写 CSV 导出'),
      assistantContent: '助手技术方案：先写 CSV 导出',
      lastUserContent: '实现导出功能',
    });
    expect(launches).toEqual(['实现导出功能']);
  });
});
