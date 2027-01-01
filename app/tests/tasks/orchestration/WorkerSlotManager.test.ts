// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * O1-2：WorkerSlotManager 最小 worker 槽位 / 人类优先 / 项目级上限测试。
 */
import { describe, expect, it } from 'bun:test';
import { WorkerSlotManager } from '../../../src/tasks/orchestration/WorkerSlotManager';

describe('O1-2 WorkerSlotManager', () => {
  it('常规任务占满 maxWorkers 后入队；人类消息可用额外 1 槽立即执行', () => {
    const slots = new WorkerSlotManager({ maxWorkers: 2 });
    const a = slots.request({ leaseId: 'a', workItemId: 'w1' });
    const b = slots.request({ leaseId: 'b', workItemId: 'w2' });
    expect(a.granted && b.granted).toBe(true);

    const c = slots.request({ leaseId: 'c', workItemId: 'w3' });
    expect(c.granted).toBe(false);
    if (!c.granted) expect(c.position).toBe(1);

    // 常规槽已满（2/2）；human 仍可用额外槽（3 = max + 1）
    const human = slots.request({
      leaseId: 'human-1',
      workItemId: 'w-human',
      priority: 'human',
    });
    expect(human.granted).toBe(true);
    if (human.granted) {
      expect(human.lease.humanReserve).toBe(true);
      expect(human.lease.priority).toBe('human');
    }
    expect(slots.snapshot()).toMatchObject({
      activeTotal: 3,
      activeNormal: 2,
      activeHuman: 1,
      queuedNormal: 1,
      queuedHuman: 0,
      maxWorkers: 2,
    });
  });

  it('释放槽位后按 human 优先 → FIFO 唤醒；不突破总容量', () => {
    const slots = new WorkerSlotManager({ maxWorkers: 1 });
    slots.request({ leaseId: 'n1', workItemId: 'w1' });
    slots.request({
      leaseId: 'h1',
      workItemId: 'w-h1',
      priority: 'human',
    });
    // 总活跃 2 = maxWorkers + 1（人类额外槽已占）
    const n2 = slots.request({ leaseId: 'n2', workItemId: 'w2' });
    const h2 = slots.request({
      leaseId: 'h2',
      workItemId: 'w-h2',
      priority: 'human',
    });
    expect(n2.granted).toBe(false);
    expect(h2.granted).toBe(false);

    // 释放 n1：唤醒队列中 human 优先（h2），n2 仍排队
    const promoted1 = slots.release('n1');
    expect(promoted1.map((l) => l.leaseId)).toEqual(['h2']);
    expect(slots.snapshot()).toMatchObject({
      activeTotal: 2,
      activeHuman: 2,
      queuedNormal: 1,
      queuedHuman: 0,
    });

    // 再释放 h1：总容量允许 n2（1 human + 1 normal = max + 1）
    const promoted2 = slots.release('h1');
    expect(promoted2.map((l) => l.leaseId)).toEqual(['n2']);
    expect(slots.snapshot()).toMatchObject({
      activeTotal: 2,
      activeNormal: 1,
      activeHuman: 1,
      queuedNormal: 0,
    });
  });

  it('项目级上限：projectMaxWorkers 限制单项目常规并发，其它项目不受阻', () => {
    const slots = new WorkerSlotManager({
      maxWorkers: 5,
      projectMaxWorkers: 1,
    });
    const p1 = slots.request({
      leaseId: 'p1-a',
      workItemId: 'w1',
      projectId: 'p1',
    });
    expect(p1.granted).toBe(true);
    const p1b = slots.request({
      leaseId: 'p1-b',
      workItemId: 'w2',
      projectId: 'p1',
    });
    expect(p1b.granted).toBe(false);
    const p2 = slots.request({
      leaseId: 'p2-a',
      workItemId: 'w3',
      projectId: 'p2',
    });
    expect(p2.granted).toBe(true);

    // 项目级 human 可用额外 1 槽（p1 常规 1 + human 1 = 2 = projectMax + 1）
    const p1Human = slots.request({
      leaseId: 'p1-h',
      workItemId: 'w4',
      projectId: 'p1',
      priority: 'human',
    });
    expect(p1Human.granted).toBe(true);
  });

  it('同 leaseId 重复请求幂等；release 未知租约返回空；reset 清空运行态', () => {
    const slots = new WorkerSlotManager({ maxWorkers: 1 });
    const first = slots.request({ leaseId: 'x', workItemId: 'w1' });
    const again = slots.request({ leaseId: 'x', workItemId: 'w1' });
    expect(first.granted && again.granted).toBe(true);
    expect(slots.snapshot().activeTotal).toBe(1);
    expect(slots.release('unknown')).toEqual([]);
    slots.reset();
    expect(slots.snapshot().activeTotal).toBe(0);
  });
});
