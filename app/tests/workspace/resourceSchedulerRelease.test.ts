// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B4（2026-12-06）：`ResourceScheduler.releaseResource` 的释放/让渡语义。
 *
 * 背景：此前 release 全仓**零调用者** ⇒ 资源锁只进不出、等待队列永不下发。
 * 本用例锁定：只释放**持有者**；释放后自动把锁让渡给队首等待者。
 */
import { describe, expect, it } from 'bun:test';

import { ResourceScheduler } from '../../src/workspace/OrchIntelligence';

describe('ResourceScheduler.releaseResource：释放与让渡', () => {
  it('非持有者释放无效；持有者释放后锁让渡给队首等待者', () => {
    const scheduler = new ResourceScheduler();

    scheduler.requestResource('wi-1', ['db'], 1);
    scheduler.requestResource('wi-2', ['db'], 5);

    let status = scheduler.getResourceStatus();
    expect(status).toMatchObject([
      { resource: 'db', lockedBy: 'wi-1', queueLength: 1 },
    ]);

    // 非持有者（wi-2 仍在等待）释放 ⇒ 不得抢走 wi-1 的锁
    scheduler.releaseResource('db', 'wi-2');
    status = scheduler.getResourceStatus();
    expect(status).toMatchObject([
      { resource: 'db', lockedBy: 'wi-1', queueLength: 1 },
    ]);

    // 持有者释放 ⇒ 自动把锁让渡给队首等待者
    scheduler.releaseResource('db', 'wi-1');
    status = scheduler.getResourceStatus();
    expect(status).toMatchObject([
      { resource: 'db', lockedBy: 'wi-2', queueLength: 0 },
    ]);

    // 最后一个持有者释放 ⇒ 无锁（空等待队列仍作为资源键保留）
    scheduler.releaseResource('db', 'wi-2');
    status = scheduler.getResourceStatus();
    expect(status).toMatchObject([
      { resource: 'db', lockedBy: null, queueLength: 0 },
    ]);
  });
});
