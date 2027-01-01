/**
 * 会话级循环对象生命周期回归（2026-10-19，源码排查报告 D1 / D2 / D6）。
 *
 * 修复前的缺陷（静态取证结论，见 `_bug_report.md`）：
 *  - **D1**：`deleteSession` 只注销进程级注册表，`_taorLoops` / `_planDrivenLoops`
 *    全仓无 `.delete`/`.clear` ⇒ 每个已删会话永久占用一条 TAORLoop + 一条 PlanDrivenLoop；
 *  - **D2**：扩容续跑实例的缓存键带 `::turnsXn` 后缀，而注册键是裸 `sessionId`
 *    ⇒ 扩容实例在端点/steering 上失联，却永久留在缓存里；
 *  - **D6**：`flushAllCheckpoints` 直接遍历 `_taorLoops.values()` ⇒ 同一会话的多个实例
 *    会被并发 flush 两次。
 *
 * 本文件用**真实 `ChatManagerImpl`** 锁定三条契约：
 *  ① 删除会话后，该会话的**全部**缓存键（含 `::turnsXn`）与 PDL 条目被回收；
 *  ② 端点（`handleListCheckpoints`）指向**最近一次取用**的实例（扩容实例可达）；
 *  ③ `flushAllCheckpoints` 对同一会话只 flush 一次。
 */
import { describe, expect, it } from 'bun:test';
import type http from 'http';

import { setCoreApiAppDeps } from '../../src/runtime/api/CoreAPIImpl';
import { minimalCoreApiAppDeps } from '../helpers/coreApiAppDeps';
import { ChatManagerImpl } from '../../src/chat/ChatManager.js';
import { handleListCheckpoints } from '../../src/infrastructure/http/handlers/checkpoint-handlers';
import type { TAORLoop } from '@modules/query/TAORLoop.js';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
import { SessionScopedRegistry } from '@openliri/infra/utils/SessionScopedRegistry';

// 组合根最小依赖：checkpoint handler 经 CoreAPIImpl 读取检查点
setCoreApiAppDeps(minimalCoreApiAppDeps());

/** 私有成员访问（同 `taorLoopResumeWiring.test.ts` 的 Testable 写法） */
type ChatManagerInternals = {
  _getOrCreateTAORLoop(
    sessionId: string,
    opts?: { maxTurnsMultiplier?: number }
  ): TAORLoop;
  _taorLoops: SessionScopedRegistry<TAORLoop>;
  _planDrivenLoops: SessionScopedRegistry<unknown>;
  _pendingInteractions: SessionScopedRegistry<PendingInteractionEntry>;
  _loopDetectors: SessionScopedRegistry<unknown>;
  getLoopDetector(sessionId: string): unknown;
  _unregisterAllTaorLoops(): void;
};

const internals = (cm: ChatManagerImpl): ChatManagerInternals =>
  cm as unknown as ChatManagerInternals;

function makeReq(url: string, method = 'GET'): http.IncomingMessage {
  return { url, method, headers: {} } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
  };
}

/** 以 handler 行为探测该会话在进程级注册表中的端口（未注册 ⇒ `{checkpoints: []}`） */
async function registryCheckpoints(
  sessionId: string
): Promise<Record<string, unknown>> {
  const { res, read } = makeRes();
  await handleListCheckpoints(
    makeReq(`/v1/sessions/${sessionId}/checkpoints`),
    res
  );
  return read().body;
}

describe('会话级循环对象生命周期（D1/D2/D6）', () => {
  it('D2：扩容实例被取用后，端点指向它（不再被基础实例覆盖）', async () => {
    const cm = new ChatManagerImpl();
    const sid = 'loop-lifecycle-x2';
    const base = internals(cm)._getOrCreateTAORLoop(sid);
    base.getCheckpointsForSession = async () => [{ id: 'base' }] as never;

    const expanded = internals(cm)._getOrCreateTAORLoop(sid, {
      maxTurnsMultiplier: 2,
    });
    expect(expanded).not.toBe(base);
    expanded.getCheckpointsForSession = async () => [{ id: 'x2' }] as never;

    // 修复前：注册只在「首次创建」发生 ⇒ 扩容实例不登记，端点仍返回 base 的检查点。
    expect(await registryCheckpoints(sid)).toEqual({
      checkpoints: [{ id: 'x2' }],
    });

    internals(cm)._unregisterAllTaorLoops();
  });

  it('D1：删除会话回收全部缓存键（含 ::turnsXn）与 PlanDrivenLoop', async () => {
    const cm = new ChatManagerImpl();
    const sid = 'loop-lifecycle-delete';
    internals(cm)._getOrCreateTAORLoop(sid);
    internals(cm)._getOrCreateTAORLoop(sid, { maxTurnsMultiplier: 2 });
    // PDL 的完整构建依赖真实 TAOR 上下文，此处只验证「会话级 Map 被回收」这一契约
    internals(cm)._planDrivenLoops.set(sid, { stub: true });
    // S1/S2：待处理交互也属会话级缓存 —— 拆除时必须一并回收
    internals(cm)._pendingInteractions.set(sid, {
      questionId: 'q_stale',
      promise: Promise.resolve([]),
      resolve: () => {},
      expiresAt: Date.now() + 60_000,
    });

    expect(internals(cm)._taorLoops.size).toBe(2);
    expect(internals(cm)._taorLoops.keysOf(sid)).toHaveLength(2);

    // 无落盘会话时拆除可能抛错 —— 注销必须是**第一步**（与拆除结果解耦）
    await cm.deleteSession(sid).catch(() => {});

    // S2 不变式：拆除后该会话在三张会话级表中的残留均为 0
    expect(internals(cm)._taorLoops.size).toBe(0);
    expect(internals(cm)._planDrivenLoops.size).toBe(0);
    expect(internals(cm)._pendingInteractions.size).toBe(0);
    expect(internals(cm)._taorLoops.keysOf(sid)).toHaveLength(0);
    expect(internals(cm)._planDrivenLoops.keysOf(sid)).toHaveLength(0);
    expect(internals(cm)._pendingInteractions.keysOf(sid)).toHaveLength(0);
    expect(await registryCheckpoints(sid)).toEqual({ checkpoints: [] });
  });

  it('P0-3：LoopDetector 按会话分桶，且随会话拆除回收', async () => {
    const cm = new ChatManagerImpl();
    const sidA = 'loop-detector-a';
    const sidB = 'loop-detector-b';

    const a = internals(cm).getLoopDetector(sidA);
    const b = internals(cm).getLoopDetector(sidB);
    // 会话隔离：不同会话不得共享检测历史
    expect(a).not.toBe(b);
    // 同会话幂等：重复取用返回同一实例（run 内状态连续）
    expect(internals(cm).getLoopDetector(sidA)).toBe(a);
    expect(internals(cm)._loopDetectors.keysOf(sidA)).toEqual([sidA]);

    // 拆除会话 ⇒ 该会话的 detector 必须回收（不影响其他会话）
    await cm.deleteSession(sidA).catch(() => {});
    expect(internals(cm)._loopDetectors.keysOf(sidA)).toHaveLength(0);
    expect(internals(cm)._loopDetectors.keysOf(sidB)).toHaveLength(1);

    internals(cm)._unregisterAllTaorLoops();
  });

  it('D6：同一会话多个实例只 flush 一次', async () => {
    const cm = new ChatManagerImpl();
    const sid = 'loop-lifecycle-flush';
    const base = internals(cm)._getOrCreateTAORLoop(sid);
    const expanded = internals(cm)._getOrCreateTAORLoop(sid, {
      maxTurnsMultiplier: 2,
    });

    let flushCalls = 0;
    base.flushCheckpoint = async () => {
      flushCalls++;
    };
    expanded.flushCheckpoint = async () => {
      flushCalls++;
    };

    await cm.flushAllCheckpoints();
    expect(flushCalls).toBe(1);

    internals(cm)._unregisterAllTaorLoops();
  });
});
