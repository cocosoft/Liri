/**
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：TAOR **正常完成**也必须落 `phase=completed`
 * 检查点标记。
 *
 * 缺陷：`finalize()` 只在 `stopReason !== 'completed'` 时落盘 ⇒ 该轮中途保存的 `phase=act`
 * 检查点永远是"最新未完成"，24h 内每次启动都被 Durable Resume 反复恢复（同一 checkpointId
 * 于 09:50 / 09:52 / 10:09 连续恢复，并反复注入"会话已从断点恢复"）。
 */
import { describe, expect, it } from 'bun:test';
import { TAORLoop } from '@modules/query/TAORLoop.js';
import type { QueryEngine } from '@modules/query/QueryEngine.js';
import { MemoryCheckpointStorage } from '@modules/query/taor/MemoryCheckpointStorage.js';
import { ResumeManager } from '@modules/query/ResumeManager.js';
import { TAORPhase } from '@modules/query/types.js';

interface TestableLoop {
  turnCount: number;
  currentPhase: TAORPhase;
  stopReason: string;
  finalize(): unknown;
  _pendingCheckpointFlush: Promise<void> | null;
}

describe('TAOR 正常收尾：落盘 completed 标记（防幽灵恢复）', () => {
  it('stopReason=completed ⇒ 新检查点 phase=completed，且不被 Durable Resume 选中', async () => {
    const sessionId = 'sess-completed-marker';
    const storage = new MemoryCheckpointStorage();
    const loop = new TAORLoop({} as unknown as QueryEngine, {
      sessionId,
      enableCheckpoint: true,
      checkpointStorage: storage,
      checkpointInterval: 1,
    }) as unknown as TestableLoop;

    loop.turnCount = 2;
    loop.currentPhase = TAORPhase.ACT;
    loop.stopReason = 'completed';

    loop.finalize();
    await loop._pendingCheckpointFlush;

    const checkpoints = await storage.findBySessionId(sessionId);
    expect(checkpoints?.length).toBe(1);
    expect(checkpoints?.[0]?.phase).toBe(TAORPhase.COMPLETED);
    expect(checkpoints?.[0]?.turnCount).toBe(2);

    // 负向：启动扫描不再把它当恢复候选（修复前 phase=act 会被反复恢复）
    const manager = new ResumeManager(storage);
    expect(await manager.scanPending()).toEqual([]);
    expect(await manager.hasPending(sessionId)).toBe(false);
  });
});
