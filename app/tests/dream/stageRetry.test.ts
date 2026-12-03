/**
 * Dream 阶段级可重入重试（2026-12-03）
 *
 * 锁定：只重跑失败阶段；失败分类/退避复用 `infra/system/retry`，
 * 但周期内退避封顶；`permanent` 与 SOUL/USER 乐观锁冲突不重试。
 */
import { describe, expect, it } from 'bun:test';

import {
  DREAM_STAGE_MAX_ATTEMPTS,
  DREAM_STAGE_MAX_DELAY_MS,
  isPermanentDreamWriteFailure,
  runStageWithRetry,
} from '@modules/dream/stageRetry';

function networkError(message = 'socket hang up'): Error {
  return Object.assign(new Error(message), { code: 'ECONNRESET' });
}

function permanentError(): Error {
  return Object.assign(new Error('bad request'), { status: 400 });
}

describe('runStageWithRetry', () => {
  it('首次成功 ⇒ attempts=1，不等待', async () => {
    const sleeps: number[] = [];
    const result = await runStageWithRetry({
      stage: 'gather',
      executor: async () => 'ok',
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(result).toEqual({ ok: true, value: 'ok', attempts: 1 });
    expect(sleeps).toEqual([]);
  });

  it('瞬时失败后成功 ⇒ 只重跑该阶段，退避封顶', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await runStageWithRetry({
      stage: 'gather',
      executor: async () => {
        calls++;
        if (calls === 1) throw networkError();
        return 'recovered';
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: true, value: 'recovered', attempts: 2 });
    // 共享曲线 transient 首次 30s，但周期内封顶 5s
    expect(sleeps).toEqual([DREAM_STAGE_MAX_DELAY_MS]);
  });

  it('permanent 失败不重试', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await runStageWithRetry({
      stage: 'write',
      executor: async () => {
        calls++;
        throw permanentError();
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(calls).toBe(1);
    expect(result).toMatchObject({
      ok: false,
      attempts: 1,
      failureClass: 'permanent',
    });
    expect(sleeps).toEqual([]);
  });

  it('重试耗尽 ⇒ 返回最后一次错误与真实尝试次数', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await runStageWithRetry({
      stage: 'analyze',
      executor: async () => {
        calls++;
        throw networkError(`fail-${calls}`);
      },
      maxAttempts: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(calls).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(result).toMatchObject({ ok: false, attempts: 3 });
    if (!result.ok) {
      expect((result.error as Error).message).toBe('fail-3');
    }
  });

  it('shouldRetry=false 可覆盖分类（乐观锁冲突等）', async () => {
    let calls = 0;
    const result = await runStageWithRetry({
      stage: 'write',
      executor: async () => {
        calls++;
        throw networkError();
      },
      shouldRetry: () => false,
      sleep: async () => {},
    });

    expect(calls).toBe(1);
    expect(result).toMatchObject({ ok: false, attempts: 1 });
  });

  it('rate_limit 与 transient 共用曲线但保留分类', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await runStageWithRetry({
      stage: 'index.knowledgeRain',
      executor: async () => {
        calls++;
        if (calls === 1) {
          throw Object.assign(new Error('429 too many requests'), {
            status: 429,
          });
        }
        return true;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(result).toMatchObject({ ok: true, attempts: 2 });
    expect(sleeps).toEqual([DREAM_STAGE_MAX_DELAY_MS]);
  });

  it('默认最大尝试次数为 3', async () => {
    let calls = 0;
    await runStageWithRetry({
      stage: 'gather',
      executor: async () => {
        calls++;
        throw networkError();
      },
      sleep: async () => {},
    });
    expect(calls).toBe(DREAM_STAGE_MAX_ATTEMPTS);
  });
});

describe('isPermanentDreamWriteFailure', () => {
  it('事务包装保留 causeCode ⇒ 乐观锁冲突判定为永久失败', () => {
    const wrapped = Object.assign(new Error('梦境事务执行失败：冲突'), {
      code: 'DREAM_TX_FAILED',
      context: { causeCode: 'DREAM_SOUL_CONFLICT' },
    });
    expect(isPermanentDreamWriteFailure(wrapped)).toBe(true);

    expect(
      isPermanentDreamWriteFailure(
        Object.assign(new Error('x'), { code: 'DREAM_USER_CONFLICT' })
      )
    ).toBe(true);
  });

  it('普通事务失败 / 写入失败 ⇒ 可重试', () => {
    expect(
      isPermanentDreamWriteFailure(
        Object.assign(new Error('x'), {
          code: 'DREAM_TX_FAILED',
          context: { causeCode: 'DREAM_SOUL_WRITE_FAILED' },
        })
      )
    ).toBe(false);
    expect(isPermanentDreamWriteFailure(new Error('x'))).toBe(false);
    expect(isPermanentDreamWriteFailure(null)).toBe(false);
  });
});
