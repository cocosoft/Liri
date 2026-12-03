/**
 * P1-4（2026-12-03）：cron 连续失败 → 结构化 attention
 *
 * 锁定 `notifyCronFailureAttention` 的契约：
 * ① 有归属会话 ⇒ 提交一条 `question`（带 attention.question / ticketId 与「重试 / 禁用」选项）；
 * ② 无归属会话 ⇒ 不投递（无处可投，不是静默吞掉错误）；
 * ③ 投递失败 ⇒ fail-open，不反向影响调度主流程。
 */
import { describe, expect, it } from 'bun:test';

import { notifyCronFailureAttention } from '@modules/tasks/cron/GlobalCronScheduler';
import type { CronJob } from '@modules/tasks/cron/types';
import type { InboxSubmitInput } from '@openliri/service/runtime/InboxManager';

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'job-attention-1',
    name: '每日报表',
    skills: [],
    schedule: { kind: 'cron', display: '每天', expr: '0 9 * * *' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: new Date().toISOString(),
    deliver: 'none',
    ...overrides,
  };
}

describe('notifyCronFailureAttention', () => {
  it('有归属会话 ⇒ 提交结构化 attention（ticketId=job.id，选项 重试/禁用）', async () => {
    const calls: Array<{ item: InboxSubmitInput; sessionId: string }> = [];

    notifyCronFailureAttention(
      makeJob({ id: 'job-1', name: '每日报表', sessionKey: 'sess-1' }),
      '连续失败 3 次（上限 3）',
      async (item, sessionId) => {
        calls.push({ item, sessionId });
        return {};
      }
    );
    await Promise.resolve();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.sessionId).toBe('sess-1');
    expect(calls[0]!.item).toMatchObject({
      sessionId: 'sess-1',
      type: 'question',
      title: '定时任务连续失败：每日报表',
      message: '连续失败 3 次（上限 3）',
      offlineCapable: false,
      source: 'cron',
      options: ['重试', '禁用'],
      attention: {
        question: '该定时任务连续失败，是否重试或禁用？',
        ticketId: 'job-1',
      },
    });
  });

  it('无归属会话 ⇒ 不投递（无处可投）', async () => {
    let called = false;

    notifyCronFailureAttention(
      makeJob({ id: 'job-2', name: '本地任务' }),
      'boom',
      async () => {
        called = true;
        return {};
      }
    );
    await Promise.resolve();

    expect(called).toBe(false);
  });

  it('投递失败 ⇒ fail-open（不向调用方抛错）', async () => {
    notifyCronFailureAttention(
      makeJob({ id: 'job-3', name: '坏库任务', sessionKey: 'sess-3' }),
      'boom',
      async () => {
        throw new Error('inbox db down');
      }
    );

    // 覆盖 `void submit().catch(handleError)` 分支：只记录，不 rethrow
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
