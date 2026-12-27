import { describe, expect, it } from 'bun:test';

import { connectionRegistry } from '../src/core/connections/ConnectionRegistry';

describe('ConnectionRegistry 重新注册更新', () => {
  it('更新已有连接时 docRef 与其它字段一起更新，可清除为 undefined', () => {
    const id = 'docref-update-case';
    connectionRegistry.register({
      id,
      from: 'OldFrom',
      to: 'OldTo',
      type: 'api-route',
      status: 'active',
      heartbeatCheck: false,
      docRef: 'old.md',
    });

    connectionRegistry.register({
      id,
      from: 'NewFrom',
      to: 'NewTo',
      type: 'lifecycle',
      status: 'active',
      heartbeatCheck: true,
      docRef: 'new.md',
    });

    let conn = connectionRegistry.getAll().find((c) => c.id === id);
    expect(conn).toBeDefined();
    expect(conn?.from).toBe('NewFrom');
    expect(conn?.to).toBe('NewTo');
    expect(conn?.type).toBe('lifecycle');
    expect(conn?.status).toBe('active');
    expect(conn?.heartbeatCheck).toBe(true);
    expect(conn?.docRef).toBe('new.md');

    connectionRegistry.register({
      id,
      from: 'NewFrom',
      to: 'NewTo',
      type: 'lifecycle',
      status: 'active',
      heartbeatCheck: true,
    });

    conn = connectionRegistry.getAll().find((c) => c.id === id);
    expect(conn?.docRef).toBeUndefined();
  });

  it('getAll/verifyAll 返回快照，外部修改不污染内部连接', () => {
    const id = 'snapshot-isolation-case';
    connectionRegistry.register({
      id,
      from: 'A',
      to: 'B',
      type: 'api-route',
      status: 'active',
      heartbeatCheck: false,
      docRef: 'docs.md',
    });

    const target = connectionRegistry.getAll().find((c) => c.id === id)!;
    target.status = 'deprecated';
    target.docRef = 'hacked.md';
    target.heartbeatCheck = true;
    target.type = 'lifecycle';

    const fresh = connectionRegistry.getAll().find((c) => c.id === id)!;
    expect(fresh.status).toBe('active');
    expect(fresh.docRef).toBe('docs.md');
    expect(fresh.heartbeatCheck).toBe(false);
    expect(fresh.type).toBe('api-route');

    const verified = connectionRegistry
      .verifyAll()
      .passed.find((c) => c.id === id)!;
    verified.status = 'deprecated';
    verified.docRef = 'tampered.md';
    const afterVerify = connectionRegistry.getAll().find((c) => c.id === id)!;
    expect(afterVerify.status).toBe('active');
    expect(afterVerify.docRef).toBe('docs.md');
  });
});
