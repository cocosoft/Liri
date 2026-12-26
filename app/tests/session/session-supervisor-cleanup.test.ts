// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * SessionSupervisor 联动清理检查点测试
 *
 * 背景：会话监管器定期回收 idle/ended 超阈值会话，若不同步清理检查点，
 * 会产生孤儿检查点。
 * 修复：SessionSupervisor 构造注入 cleanupSessionCheckpoints 回调，回收会话后联动清理。
 */
import { describe, it, expect, beforeEach, spyOn } from 'bun:test';
import { getLogger } from '@openliri/infra/monitoring';

import {
  SessionSupervisor,
  type SessionStore,
} from '@modules/session/maintenance/SessionSupervisor';

describe('SessionSupervisor 联动清理检查点', () => {
  let cleanupCalls: string[];

  beforeEach(() => {
    cleanupCalls = [];
  });

  it('空闲超阈值会话不被物理删除（H1：数据保留，仅日志）', async () => {
    const deleted: string[] = [];
    const store: SessionStore = {
      listSessions: async () => [
        {
          id: 's_idle',
          lastActivityAt: Date.now() - 3 * 60 * 60 * 1000,
          status: 'idle',
          createdAt: Date.now() - 24 * 60 * 60 * 1000,
        },
      ],
      markIdle: async () => {},
      deleteSession: async (sessionId: string) => {
        deleted.push(sessionId);
      },
    };

    const supervisor = new SessionSupervisor(
      store,
      { forceRecycleThreshold: 2 * 60 * 60 * 1000 },
      async (sessionId: string) => {
        cleanupCalls.push(sessionId);
      }
    );

    await supervisor.check();

    // H1 修复（2026-08-13）：空闲/结束会话不再物理删除（原 fs.rm 会话目录
    // 会丢失 session.json + messages.jsonl），仅记录日志——数据保留，用户可随时重开。
    expect(deleted).toEqual([]);
    expect(cleanupCalls).toEqual([]);
  });

  it('空闲保留告警按会话去重：连续检查只告警一次，恢复后再超阈值可再告警', async () => {
    const logger = getLogger('session:supervisor');
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
    let status: 'idle' | 'running' = 'idle';
    const store: SessionStore = {
      listSessions: async () => [
        {
          id: 's_idle_dedupe',
          lastActivityAt: Date.now() - 3 * 60 * 60 * 1000,
          status,
          createdAt: Date.now() - 24 * 60 * 60 * 1000,
        },
      ],
      markIdle: async () => {},
      deleteSession: async () => {},
    };
    const supervisor = new SessionSupervisor(
      store,
      { forceRecycleThreshold: 2 * 60 * 60 * 1000 },
      async () => {}
    );
    try {
      await supervisor.check();
      await supervisor.check();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // 会话恢复活动后再次空闲超阈值 ⇒ 可重新提示一次
      status = 'running';
      await supervisor.check();
      status = 'idle';
      await supervisor.check();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('多个空闲超阈值会话在同一轮检查中合并为一条 warn', async () => {
    const logger = getLogger('session:supervisor');
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
    const now = Date.now();
    const store: SessionStore = {
      listSessions: async () =>
        Array.from({ length: 5 }, (_, i) => ({
          id: `s_idle_batch_${i}`,
          lastActivityAt: now - 3 * 60 * 60 * 1000,
          status: 'idle' as const,
          createdAt: now - 24 * 60 * 60 * 1000,
        })),
      markIdle: async () => {},
      deleteSession: async () => {},
    };
    const supervisor = new SessionSupervisor(
      store,
      { forceRecycleThreshold: 2 * 60 * 60 * 1000 },
      async () => {}
    );
    try {
      await supervisor.check();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('单会话故障被隔离：一条抛错不影响其余会话监管', async () => {
    const marked: string[] = [];
    const store: SessionStore = {
      listSessions: async () => [
        {
          id: 's_bad',
          lastActivityAt: Date.now() - 60 * 60 * 1000,
          status: 'running',
          createdAt: Date.now() - 3 * 60 * 60 * 1000,
        },
        {
          id: 's_good',
          lastActivityAt: Date.now() - 60 * 60 * 1000,
          status: 'running',
          createdAt: Date.now() - 3 * 60 * 60 * 1000,
        },
      ],
      markIdle: async (sessionId: string) => {
        if (sessionId === 's_bad') {
          throw new TypeError('this.metadata.toJSON is not a function');
        }
        marked.push(sessionId);
      },
      deleteSession: async () => {},
    };
    const supervisor = new SessionSupervisor(
      store,
      {
        staleThreshold: 30 * 60 * 1000,
        forceRecycleThreshold: 2 * 60 * 60 * 1000,
      },
      async () => {}
    );
    await expect(supervisor.check()).resolves.toBeUndefined();
    expect(marked).toEqual(['s_good']);
  });

  it('活跃会话不被回收、不触发检查点清理', async () => {
    const deleted: string[] = [];
    const store: SessionStore = {
      listSessions: async () => [
        {
          id: 's_active',
          lastActivityAt: Date.now(),
          status: 'running',
          createdAt: Date.now() - 60 * 1000,
        },
      ],
      markIdle: async () => {},
      deleteSession: async (sessionId: string) => {
        deleted.push(sessionId);
      },
    };

    const supervisor = new SessionSupervisor(
      store,
      { forceRecycleThreshold: 2 * 60 * 60 * 1000 },
      async (sessionId: string) => {
        cleanupCalls.push(sessionId);
      }
    );

    await supervisor.check();

    expect(deleted).toEqual([]);
    expect(cleanupCalls).toEqual([]);
  });
});
